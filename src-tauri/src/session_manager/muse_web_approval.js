(policy, revision) => {
  // A watcher belongs to one loaded account page. Never inherit the global protocol setting.
  if (window !== window.top || !['https://muse.ai', 'https://www.muse.ai'].includes(location.origin)) return;
  const previous = window.__museBoardReview;
  if (previous && previous.revision >= revision) return;
  previous?.stop();
  let timer, interval, observer;
  let demandActive = policy.demandActive !== false, demandRecovery = policy.recoveryAllowed !== false;
  let pendingDemand = policy.pendingDemand === true, activation = 0;
  let lastContentChange = Date.now();
  const handled = previous?.handled || new WeakMap();
  const handledCards = previous?.handledCards || new WeakMap();
  const ids = previous?.ids || new Set();
  const expanded = previous?.expanded || new WeakSet();
  const state = window.__museBoardReview = {
    // Keep the document marker when a policy change reinstalls this watcher.
    documentStart: previous?.documentStart ?? Math.trunc(performance.timeOrigin || Date.now()),
    get displayStatus() {
      if (!demandActive || !demandRecovery) return state.status;
      if (state.phase === 'recoveryExhausted' && ['waiting','idleCheck','idleStalled','disconnected','loadingPanel','panelStalled','cooldown'].includes(state.status)) return state.phase;
      if (!inBackground) return state.status === 'waiting' && !state.connected ? 'foregroundIdle' : state.status;
      if (!state.phase) return state.status === 'waiting' && idleSince ? 'idleWatching' : state.status;
      if (state.status === 'waiting' && state.connected) return 'checkingConnection';
      if (state.status === 'disconnected' && !cooling) return state.status;
      if (['waiting', 'cooldown', 'disconnected', 'refreshFailed'].includes(state.status)) return state.phase;
      return state.status;
    },
    revision, handled, handledCards, ids, expanded, status: 'off', clicks: previous?.clicks || 0,
    stop() {
      clearTimeout(timer);
      clearInterval(interval);
      observer?.disconnect();
      for (const type of ['click','pointerdown','keydown','input']) document.removeEventListener(type, interaction, true);
      for (const type of ['online','pageshow']) window.removeEventListener(type, onRestore);
      state.pulse = state.recover = state.sleepSample = undefined;
    },
  };
  const simple = policy.simple === true;
  const fullApproval = policy.mode === 'full';
  if (!fullApproval && !simple && !policy.browser && !policy.web && !policy.receive) return;
  const defaultKeywords = __MUSE_DEFAULT_KEYWORDS__;
  const keywords = Array.isArray(policy.keywords) ? policy.keywords.filter(word => typeof word === 'string' && word.trim()) : defaultKeywords;

  state.status = 'starting';
  const controls = 'button,[role="button"]';
  const inline = '[data-testid="hatch-inline-approval-card"]';
  const boundary = inline + ',[data-approval-id],[data-request-id]';
  const excludedContent = '[role="listbox"],[role="menuitem"],[role="option"],summary,form,dialog,[role="dialog"],[role="menu"],[role="log"],[role="feed"],[aria-label="聊天消息"],[aria-label="聊天对话"],pre,code,blockquote,a[href],[contenteditable="true"],[data-testid*="history" i],[data-testid*="message" i]';
  const excluded = 'nav,' + excludedContent;
  const history = /批准记录|审批记录|历史记录|已处理|已完成的请求/;
  // These patterns classify configured matches for status messages only.
  const grantRisk = /永久|始终|总是允许|一直允许|批量|全部允许|全部接受|接受全部|不再询问|记住此选择|always|forever|permanent|allowall|acceptall/i;
  const staleRisk = /已过期|已拒绝|已批准|已允许|已接受|审批失败|请求失败|已撤销|超时/i;
  const paymentRisk = /支付|付款|转账|充值|提现|汇款|扣款|确认购买|立即购买|确认订阅|确认续费|payment\s+checkout|purchase\s+now|transfer\s+money|confirm\s+(?:payment|purchase|subscription)|\b(?:pay\s+now|top\s*up|withdraw\s+(?:money|funds))\b/i;
  const accountRisk = /删除[账帐][号户]|注销[账帐][号户]|退出登录|退出账户|确认退出|停用账号|永久封禁|修改密码|更改邮箱|delete\s+(?:my\s+)?account|logout|log\s+out|sign\s+out|deactivate\s+account|reset\s+account/i;
  const compact = s => (s || '').normalize('NFKC').replace(/[\s\u200b\ufeff\u2066-\u2069\u200e\u200f\ufe00-\ufe0f]/g, '');
  const textRiskReason = text => {
    // Full approval skips all keyword checks, including shared danger hooks.
    // Both modes retain card identity, history exclusion and deduplication.
    if (fullApproval) return '';
    const raw = compact(text).toLocaleLowerCase();
    const matched = keywords.find(word => {
      const key = compact(word).toLocaleLowerCase();
      return key && raw.includes(key);
    });
    // No implicit deny list is applied after the configurable list.
    if (!matched) return '';
    const normalized = matched.normalize('NFKC');
    const flat = compact(normalized);
    if (paymentRisk.test(normalized) || paymentRisk.test(flat)) return 'payment';
    if (accountRisk.test(normalized) || accountRisk.test(flat)) return 'account';
    if (grantRisk.test(flat)) return 'permission';
    if (staleRisk.test(flat)) return 'unavailable';
    return 'keyword';
  };
  const forbidden = { test: text => Boolean(textRiskReason(text)) };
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
    return Boolean(card.closest(inline)) || headinglessBrowserRequest(card);
  };
  const names = new Set(['允许', '允许一次', '使用浏览器', '接受']);
  const desired = name => {
    // Specific Muse request types must win when the general/simple switch is
    // also enabled. Otherwise “使用浏览器” is routed to simpleCard(), which
    // only understands the 允许/允许一次 pair and silently leaves browser
    // approvals pending.
    if (name === '使用浏览器' && policy.browser === true) return 'browser';
    if ((name === '允许一次' || name === '允许') && policy.web === true) return 'web';
    if (name === '接受' && policy.receive === true) return 'receive';
    if (simple && names.has(name)) return 'simple';
  };
  const matchesTitle = (text, kind) => {
    const titles = text.match(/使用[你您]的?已登录的?浏览器\?|访问网页来完成这项任务\?|使用Browser打开这个网站\?|接[受收]来自[^?]{1,60}?的\d+个文件\?/g);
    if (titles?.length !== 1) return false;
    if (kind === 'browser') return /^(?:为|允许|让)[^?]{1,60}使用[你您]的?已登录的?浏览器\?/.test(text);
    if (kind === 'web' && /使用Browser上传|想将.+上传到/i.test(text)) return false;
    if (kind === 'web') return /^允许[^?]{1,60}(?:访问网页来完成这项任务|使用Browser打开这个网站)\?/.test(text);
    return /^接[受收]来自[^?]{1,60}的1个文件\?/.test(text) &&
      (text.match(/(?:[·•⋅・∙]|\.[a-z]{1,10})\d+(?:\.\d+)?(?:[KMGT]i?)?B/gi) || []).length === 1;
  };
  // Muse nests the entire request summary inside a disclosure button. It is
  // distinct from the allow/deny pair and must never be treated as consent.
  const signedSummary = /wantsto(?:start|open|use).{0,48}signed[-‐‑–]?inbrowser/i;
  const nativeWebRequest = '[aria-label="浏览器的批准请求"]';
  function websiteDetails(el) {
    const card = el.closest(nativeWebRequest);
    return card && matchesTitle(compact(card.innerText), 'web') &&
      el.matches('[aria-expanded="false"],[aria-expanded="true"]') &&
      !el.matches('[aria-haspopup]:not([aria-haspopup="false"]),[aria-pressed]') &&
      !el.querySelector(controls) && /(?:查看详情|隐藏详情)$/.test(label(el));
  }
  function websiteMenu(el, card) {
    // This split-button menu is never opened. Only the ordinary allow action
    // is eligible, while every other menu or permanent grant stays blocked.
    const owner = card.closest(nativeWebRequest);
    const caption = compact(el.innerText).replace(/[⌄∨▼▾]/g, '');
    const aria = compact(el.getAttribute('aria-label'));
    return owner && el.closest(nativeWebRequest) === owner &&
      matchesTitle(compact(owner.innerText), 'web') &&
      (!aria || aria === '更多允许选项') && (!caption || caption === '更多允许选项') &&
      (aria === '更多允许选项' || caption === '更多允许选项') &&
      el.matches('[aria-haspopup="menu"],[aria-haspopup="true"]') &&
      !el.matches('[aria-expanded="true"]') && !el.querySelector(controls);
  }
  function detailsOnly(el, kind) {
    const text = label(el);
    if (el.matches('[aria-haspopup]:not([aria-haspopup="false"]),[aria-pressed]')) return false;
    if (kind === 'web' && websiteDetails(el)) return true;
    if (['', '详情', '展开', '收起', '更多', '显示详情', '隐藏详情'].includes(text)) return true;
    return kind === 'browser' && el.hasAttribute('aria-expanded') &&
      signedSummary.test(text) && !/同意|允许|拒绝|授权|批准一次|使用浏览器|不使用/.test(text);
  }
  // Some native Approval panels omit the pending heading. Recognize only a
  // browser request before the receipts in the unique selected avatar panel.
  // The normal card inspection still checks policy, danger text and controls.
  function headinglessBrowserRequest(el) {
    if (el.closest(excluded + ',[aria-label="聊天消息"],[aria-label="聊天对话"]')) return false;
    const group = reviewTabs();
    if (!group || group.active !== group.button) return false;
    const root = panelRoot(group);
    if (!root?.contains(el) || !(group.box.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
    const receipts = [...root.querySelectorAll('h1,h2,h3,h4,[role="heading"]')].filter(h =>
      visible(h) && !h.closest(excluded + ',' + boundary) && /^(批准记录|审批记录)$/.test(compact(h.innerText)));
    if (receipts.length !== 1 || !(el.compareDocumentPosition(receipts[0]) & Node.DOCUMENT_POSITION_FOLLOWING) ||
        receipts[0].contains(el)) return false;
    for (let card = el; card && card !== root; card = card.parentElement) {
      if (card.contains(receipts[0]) || card.matches('main,form,article,[role="log"],[role="feed"]')) return false;
      const text = compact(card.innerText);
      if (matchesTitle(text, 'browser')) {
        const buttons = [...card.querySelectorAll(controls)].filter(visible);
        const yes = buttons.filter(b => label(b) === '使用浏览器');
        const no = buttons.filter(b => label(b) === '不使用');
        if (yes.length === 1 && no.length === 1 && buttons.every(b =>
          b === yes[0] || b === no[0] || detailsOnly(b, 'browser'))) return true;
        if (el.matches('[aria-expanded="false"]') && signedSummary.test(label(el)) &&
            (card === el || card.matches(boundary)) && buttons.length <= 1) return true;
      }
      if (card.matches(boundary)) return false;
    }
    return false;
  }
  const unavailable = excluded + ',[aria-disabled="true"],[aria-busy="true"],:disabled,[disabled]';
  const usable = el => visible(el) && !el.closest(unavailable) && getComputedStyle(el).pointerEvents !== 'none';
  const restrictedReason = (text, card) => {
    if (text.length > 32000 || /[\u202a-\u202e]/.test(text)) return 'structure';
    const raw = card.innerText || '';
    // Use only the configured literal list for both body and control text.
    return textRiskReason(raw) || (compact(raw) === text ? '' : textRiskReason(text));
  };
  const restricted = (text, card) => Boolean(restrictedReason(text, card));
  const side = 'aside,[role="complementary"],[data-testid*="sidebar" i]';
  // Hint only. Keep the existing decision and never send card text to the host.
  function markManual(text, reason = textRiskReason(text)) {
    state.status = 'manual';
    if (reason === 'payment') state.paymentMention = true;
    // Fixed codes only. Never return approval bodies or matched fragments.
    if (!state.manualReason || reason === 'payment') state.manualReason = reason || 'structure';
  }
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
    if (fullApproval) return !expanded.has(el) && visible(el) && !el.closest(fullExcluded + ',:disabled,[disabled],[aria-disabled="true"]') &&
      el.getAttribute('aria-expanded') === 'false' && !el.matches('[aria-haspopup]:not([aria-haspopup="false"])') &&
      !el.querySelector(controls) && fullPending(el);
    if (expanded.has(el) || !usable(el) || el.matches('[aria-haspopup]:not([aria-haspopup="false"]),[aria-pressed]') ||
        el.querySelector(controls) || !reviewArea(el)) return false;
    const text = label(el);
    const all = text + compact(el.title) + compact(el.getAttribute('aria-label'));
    if (restricted(all, el) || names.has(text) || /^(拒绝|批准|同意|确认|不使用|取消)$/.test(text)) return false;
    if ((simple || policy.web) && websiteDetails(el)) return true;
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
      if (node.matches('main,#root,#app,[role="main"]') || node.querySelector(boundary) ||
          node.querySelector('h1,h2,h3,h4,[role="heading"]')?.innerText.trim() === '需要审核') break;
      const choices = [...node.querySelectorAll(controls)].filter(el => names.has(label(el)) && visible(el));
      const pair = choices.length === 2 && new Set(choices.map(label)).size === 2 &&
        choices.every(el => ['允许','允许一次'].includes(label(el)));
      if (choices.length > 1 && !pair) break;
      card = node;
      if (node.matches(boundary + ',article,li,section,[role="listitem"]')) break;
    }
    if (owner && !owner.querySelector(boundary)) card = owner;
    if (!card || card === limit || card.querySelector(boundary)) return;
    const buttons = [...card.querySelectorAll(controls)].filter(visible);
    const text = compact(card.innerText);
    const reason = restrictedReason(text, card) || buttons.map(b => textRiskReason(b.title + ' ' + (b.getAttribute('aria-label') || ''))).find(Boolean);
    if (reason ||
        card.querySelector('input,select,textarea,[aria-checked="true"],[aria-selected="true"][role="option"],[contenteditable="true"],[role="switch"]')) {
      markManual(text, reason || 'structure');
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
    if (!usable(button) || button.closest('[aria-label="批准记录"],[aria-label="审批记录"],[aria-label="历史记录"]') ||
        button.querySelector('input,select,textarea,a[href]') ||
        button.matches('[aria-haspopup]:not([aria-haspopup="false"]),[aria-expanded],[aria-pressed],[aria-controls]') ||
        [button.title, button.getAttribute('aria-label')].some(s => s && compact(s) !== name)) return;
    // Native website requests use the same strict title and control checks
    // under both web and general approval policies.
    if (kind === 'simple') {
      if (button.closest(nativeWebRequest)) kind = 'web';
      else return simpleCard(button, name);
    }
    for (let card = button.parentElement; card && !card.matches('body,main,aside,[role="main"],[role="complementary"],#root,#app'); card = card.parentElement) {
      const text = compact(card.innerText);
      if (card.querySelector(boundary)) return;
      const reason = restrictedReason(text, card);
      if (reason) {
        markManual(text, reason);
        return;
      }
      if (matchesTitle(text, kind)) {
        // Some Muse layouts expose the request inside the selected avatar
        // panel without a sibling heading or a pending marker. The card still
        // has the unique request title and its exact positive/negative pair.
        // Treat that native request card as pending when it is inside the
        // review section. History cards remain excluded below.
        const reviewSection = card.closest('[aria-label="需要审核"]');
        const exactPair = (() => {
          const choices = [...card.querySelectorAll(controls)].filter(visible).map(label);
          return choices.length === 2 && new Set(choices).size === 2 &&
            ((kind === 'browser' && choices.includes('使用浏览器') && choices.includes('不使用')) ||
             (kind === 'web' && choices.includes('允许') && choices.includes('拒绝')) ||
             (kind === 'receive' && choices.includes('接受') && choices.includes('拒绝')));
        })();
        if (!pending(card) && !(reviewSection && exactPair)) return;
        state.status = 'choices';
        if (card.querySelector('input,textarea,select,[contenteditable="true"],[role="checkbox"],[role="switch"]')) return;
        const buttons = [...card.querySelectorAll(controls)].filter(visible);
        const negative = kind === 'browser' ? '不使用' : '拒绝';
        const others = buttons.filter(b => b !== button && label(b) !== negative);
        const controlReason = buttons.map(b => textRiskReason(b.title + ' ' + (b.getAttribute('aria-label') || ''))).find(Boolean);
        if (controlReason) { markManual(text, controlReason); return; }
        if (others.some(b => !detailsOnly(b, kind) && !(kind === 'web' && websiteMenu(b, card)))) return;
        // Reveal the complete task first. A later scan validates the updated
        // card before submitting consent.
        if (kind === 'web' && buttons.some(b => websiteDetails(b) && b.getAttribute('aria-expanded') === 'false')) return;
        const paired = buttons.filter(b => label(b) === negative).length;
        // Some Muse versions render 不使用 as plain text.
        if (paired !== 1 && !(kind === 'browser' && paired === 0 && text.endsWith('使用浏览器不使用'))) return;
        return card;
      }
      if (card.matches(boundary)) return;
    }
  }
  // Full mode is independent of the legacy per-type rules. Request titles,
  // keywords, extra form controls and permission categories never veto it.
  // Source boundaries and action direction still separate consent from chat,
  // receipts, disclosure controls and rejection actions.
  const fullExcluded = 'nav,[role="listbox"],[role="menu"],[role="menuitem"],[role="option"],[role="log"],[role="feed"],pre,code,blockquote,a[href],[contenteditable="true"],[aria-label="聊天消息"],[aria-label="聊天对话"],[data-testid*="history" i],[data-testid*="message" i],[aria-label="批准记录"],[aria-label="审批记录"],[aria-label="历史记录"]';
  const fullOwner = boundary + ',[aria-label$="批准请求"],[aria-label$="审批请求"]';
  const negativeAction = /^(?:不(?:使用|允许|同意|接受|接收|授权)|拒绝|拒收|取消|暂不|稍后|返回|关闭|停止|撤销|deny|reject|cancel|decline|close|back|notnow|never|don'?t)/i;
  const affirmativeAction = /^(?:允许|同意|确认|批准|接受|接收|使用浏览器|继续|开始|执行|提交|授权|启用|连接|加入|上传|下载|删除|购买|支付|付款|转账|充值|提现|安装|保存|完成|allow|approve|accept|confirm|continue|proceed|authorize|grant|enable|connect|join|upload|download|delete|purchase|pay|install|save|finish)/i;
  function fullAction(button) {
    if (!visible(button) || button.closest(fullExcluded + ',[aria-disabled="true"],[aria-busy="true"],:disabled,[disabled]') ||
        getComputedStyle(button).pointerEvents === 'none' || button.querySelector(controls) ||
        button.matches('[aria-haspopup]:not([aria-haspopup="false"]),[aria-expanded],[role="checkbox"],[role="switch"]')) return false;
    const name = label(button);
    return Boolean(name && name.length <= 120 && !negativeAction.test(name) &&
      !/^(?:查看详情|隐藏详情|显示详情|详情|展开|收起|更多|审核|批准页|viewdetails|hidedetails|details|more)$/i.test(name));
  }
  function fullPending(card) {
    if (card.closest(fullExcluded)) return false;
    if (pending(card)) return true;
    // Native selected-avatar panels sometimes omit their pending heading.
    const group = reviewTabs();
    const root = group && group.active === group.button && panelRoot(group);
    if (!root || !root.contains(card) || !card.matches(fullOwner)) return false;
    const receipts = [...root.querySelectorAll('h1,h2,h3,h4,[role="heading"]')]
      .filter(h => visible(h) && !h.closest('nav,[role="log"],[role="feed"],[aria-label="聊天消息"],[aria-label="聊天对话"]') && /^(批准记录|审批记录)$/.test(compact(h.innerText)));
    return receipts.length === 1 && !card.contains(receipts[0]) &&
      Boolean(card.compareDocumentPosition(receipts[0]) & Node.DOCUMENT_POSITION_FOLLOWING);
  }
  function fullCard(button) {
    if (!fullAction(button)) return;
    const owner = button.closest(fullOwner);
    if (!owner && !affirmativeAction.test(label(button))) return;
    for (let card = owner || button.parentElement; card && !card.matches('body,main,aside,[role="main"],[role="complementary"],#root,#app'); card = card.parentElement) {
      if (card.querySelector(fullOwner) || !fullPending(card)) {
        if (owner) return;
        continue;
      }
      const actions = [...card.querySelectorAll(controls)].filter(fullAction);
      const refusals = [...card.querySelectorAll(controls)].filter(b => visible(b) && !b.closest(fullExcluded) && negativeAction.test(label(b)));
      const name = label(button);
      if (!affirmativeAction.test(name) && !(owner && actions.length === 1 && refusals.length)) return;
      // Prefer the one-time action when both choices are available. Full mode
      // can still use an enabled allow action if the other one is disabled.
      if (name === '允许' && actions.some(b => label(b) === '允许一次')) return;
      if (owner || refusals.length === 1) return card;
    }
  }
  function fullKey(card) {
    const owner = card.closest('[data-approval-id],[data-request-id]');
    return owner?.dataset.approvalId || owner?.dataset.requestId ||
      'full:' + compact(card.innerText).slice(0, 32000);
  }
  // The avatar panel uses icon toggles, often without a pending-count banner.
  // Only a complete, unambiguous sibling group is safe to navigate.
  const toggles = 'button[aria-pressed],[role="button"][aria-pressed],[role="tab"][aria-selected]';
  const invalidTab = excludedContent + ',' + boundary + ',article,[role="article"],[aria-label="批准记录"],[aria-label="审批记录"],[aria-haspopup]:not([aria-haspopup="false"])';
  const tabName = el => compact(el.getAttribute('aria-label') || el.title || el.innerText);
  const safeTab = el => !el.closest(invalidTab) && !el.querySelector('input,select,textarea,a[href],button') &&
    [el.innerText, el.title, el.getAttribute('aria-label')].every(value =>
      !compact(value) || compact(value) === tabName(el) || /^\d+\+?$/.test(compact(value)));
  const selected = el => el.getAttribute(el.matches('[role="tab"]') ? 'aria-selected' : 'aria-pressed');
  function reviewTabs() {
    let result;
    for (const button of document.querySelectorAll(toggles)) {
      if (tabName(button) !== '批准' || button.closest(invalidTab) || !visible(button)) continue;
      for (let box = button.parentElement, d = 0; box && d < 4; box = box.parentElement, d++) {
        if (box.matches('body,main,#app,#root,[role="main"]')) break;
        const tabs = [...box.querySelectorAll(toggles)].filter(visible);
        if (tabs.length < 3) {
          if (box.matches(side)) break;
          continue;
        }
        const names = tabs.map(tabName).join('/');
        if (!['动态/批准/身份','动态/批准/身份/邮箱'].includes(names) || tabs[1] !== button ||
            tabs.some(t => !safeTab(t) || !['true','false'].includes(selected(t))) ||
            tabs.filter(t => selected(t) === 'true').length !== 1 ||
            box.querySelector('input,textarea,select,' + boundary)) break;
        if (result) return null;
        result = { box, button, tabs, active: tabs.find(t => selected(t) === 'true') };
        break;
      }
    }
    return result;
  }
  // Open only a recognized avatar toggle or a control explicitly associated
  // with Muse's three-tab status panel. Never click a bare account name.
  function panelOpener() {
    const candidates = new Set();
    for (const button of document.querySelectorAll(controls)) {
      if (!usable(button) || button.closest(excluded + ',' + boundary + ',article,' + chatHistory + ',' + past) ||
          button.matches('[aria-haspopup]:not([aria-haspopup="false"]),[aria-expanded="true"]') ||
          button.querySelector('input,textarea,select,a[href],button') ||
          ![button.innerText,button.title,button.getAttribute('aria-label')].every(v => !forbidden.test(compact(v)))) continue;
      const target = document.getElementById(button.getAttribute('aria-controls') || '');
      const tabs = target && [...target.querySelectorAll(toggles)].map(tabName).join('/');
      const linked = ['动态/批准/身份','动态/批准/身份/邮箱'].includes(tabs);
      const avatar = button.matches('[data-hatch-avatar-host]') || button.querySelector('[data-hatch-avatar-host]');
      const named = policy.accountName && tabName(button) === compact(policy.accountName);
      if (linked || (avatar && named)) candidates.add(button);
    }
    return candidates.size === 1 ? [...candidates][0] : null;
  }
  // Inspect the status above the switcher, never the activity feed or chat.
  function avatarStatus(group) {
    if (!group) return '';
    for (let row = group.box, d = 0; row && d < 4; row = row.parentElement, d++) {
      if (row.matches('body,main,#root,#app,[role="main"],'+side)) break;
      const header = row.previousElementSibling;
      if (!header || !visible(header) || header.closest(invalidTab) ||
          header.querySelector('main,article,form,textarea,[role="log"],[role="feed"],'+boundary)) continue;
      if (header.textContent.length > 160) break;
      const line = header.innerText.trim().split('\n').at(-1);
      // Compact layouts can put the name and the status on one line.
      const leaf = [...header.querySelectorAll('span,div,[role="status"]')].reverse()
        .find(el => !el.childElementCount && compact(el.innerText) && visible(el));
      const text = (leaf && compact(line).endsWith(compact(leaf.innerText)) ? leaf.innerText : line).trim();
      // Accept a separate status after the name, never an arbitrary suffix.
      const status = text.match(/(?:^|\s)(空闲中|Idle|已连接|Connected|已断开(?:连接)?|连接已断开|连接失败|已离线|离线|已休眠|休眠中|连接中|重新连接中|重连中|(?:Re)?connecting[.…。]*|努力工作中|工作中|思考中|生成中|处理中|执行中|发送中|上传中|正在\S+|Working|Thinking|Generating)$/i);
      return compact(status?.[1] || text);
    }
    return '';
  }
  const disconnected = status => /^(?:已断开(?:连接)?|连接已断开|连接失败|已离线|离线|已休眠|休眠中)$/.test(status);
  const connecting = status => /^(?:正在(?:重新)?连接|正在重连|连接中|重新连接中|重连中|(?:Re)?connecting)[.…。]*$/i.test(status);
  const idle = status => /^(?:空闲中|Idle)$/i.test(status);
  const paused = () => navigator.onLine === false ||
    /\/(login|auth|signin|sign-in|oauth|verify|sso|checkpoint|2fa)\b/i.test(location.pathname) ||
    [...document.querySelectorAll('input[type="password"]')].some(visible);
  const modal = () => [...document.querySelectorAll('dialog[open],[role="dialog"],[aria-modal="true"]')].some(visible);
  let manualTab = false, lastInteraction = 0, lastAction = 0;
  let lastPulse = 0, lastWake = 0, disconnectedSince = 0, wakeRequested = false;
  let lastOpen = 0, openAttempts = 0;
  let loadingSince = 0, firstPanelReady = false, startupRetry = true, nudged = false, inBackground = false;
  const panelTimeout = 20000, selectedTimeout = 30000;
  let selectedRetry = false;
  let triedReopen = false, idleReopened = false, cooling = false;
  let sidebarAttempts = 0, sidebarLastOpen = 0;
  let idleSince = 0, idleCheck = 0, idleMode, idleButton, idleNudged = false;
  const idleTimeout = 60000, idleGrace = 30000;
  function resetIdle() {
    idleSince = idleCheck = 0;
    idleMode = idleButton = undefined;
    idleNudged = false;
    idleReopened = false;
  }
  function checkIdle(group, now) {
    if (!demandRecovery) { resetIdle(); return; }
    // Receipts can remain mounted after the connection goes to sleep. Only
    // live status or activity can end this lease. Avoid reading the history.
    const mode = idleRecoveryMode(group);
    if (!mode) {
      resetIdle();
      return;
    }
    if (idleMode !== mode || idleButton !== group.button || !idleSince) {
      const justReopened = idleReopened && !idleSince;
      resetIdle();
      idleReopened = justReopened;
      idleSince = now;
      idleMode = mode;
      idleButton = group.button;
      return;
    }
    if (now - idleSince < idleTimeout) return;
    if (!idleCheck) {
      idleCheck = now;
      if (demandRecovery && now - lastWake >= 10000) wake();
    }
    state.status = refreshBlock(group, false) || (now - idleCheck < idleGrace ? 'idleCheck' :
      cooling ? 'cooldown' : 'idleStalled');
  }
  const panelScope = side + ',[data-hatch-status-panel-card]';
  function panelRoot(group) {
    if (!group) return null;
    const target = group.button.getAttribute('aria-controls');
    if (target && document.getElementById(target)) return document.getElementById(target);
    const panel = group.box.closest(panelScope);
    if (panel) return panel;
    // Some layouts use plain divs for the avatar, switcher and panel body.
    const next = group.box.nextElementSibling;
    const unrelated = 'main,form,article,[role="main"],textarea,[contenteditable],[role="log"],input';
    if (next && !next.matches(unrelated) && !next.querySelector(unrelated)) return next;
    // A wrapped switcher may have no direct sibling. Accept only a nearby,
    // unambiguous receipts container, never fall back to the chat or document.
    for (let row = group.box.parentElement, d = 0; row && d < 3; row = row.parentElement, d++) {
      if (row.matches('body,#root,#app,' + unrelated)) break;
      const body = row.nextElementSibling;
      if (!body) continue;
      if (body.matches(unrelated) || body.querySelector(unrelated) || body.closest(excludedContent + ',' + boundary)) break;
      const receipt = '[aria-label="批准记录"],[aria-label="审批记录"]';
      if (body.matches(receipt) || body.querySelectorAll(receipt).length === 1) return body;
      break;
    }
    return null;
  }
  function inReviewPanel(el, group) {
    if (!group || el.closest('form,article,[role="log"],[role="feed"],[data-testid*="message" i],'+boundary)) return false;
    return panelRoot(group)?.contains(el) && (group.box.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
  }
  function statusPlaceholder(group) {
    if (!group || group.active !== group.button ||
        !(idle(avatarStatus(group)) || connecting(avatarStatus(group)))) return false;
    const root = panelRoot(group);
    const loader = '[aria-label="正在加载状态详情"]';
    return Boolean(root && [root, ...root.querySelectorAll(loader)].some(el =>
      el.matches(loader) && visible(el) && inReviewPanel(el, group)));
  }
  function panelMounted(group, panelOpen) {
    if (group && !panelOpen) return false;
    const headings = 'h1,h2,h3,h4,[role="heading"],[aria-label="需要审核"],[aria-label="批准记录"],[aria-label="审批记录"]';
    if ([...document.querySelectorAll(headings)].some(el => !el.closest(excluded + ',article,' + boundary) &&
        visible(el) && (panelOpen || el.closest(section)) && [el.getAttribute('aria-label'), el.innerText].some(value =>
          reviewTitle.test(compact(value)) || /^(批准记录|审批记录)$/.test(compact(value))))) return true;
    const panel = panelRoot(group);
    if (!panel) return false;
    const empty = /^(?:暂无|尚无|没有)(?:待处理的?|待)?(?:批准|审批|审核)(?:记录|请求|事项|任务)[。.]?$/;
    return [panel, ...panel.querySelectorAll('[role="status"],p,span,div,[data-testid*="empty" i]')].some(el =>
      el.childElementCount < 2 && el.textContent.length < 36 && empty.test(compact(el.textContent)) &&
      inReviewPanel(el, group) && visible(el));
  }
  function idleRecoveryMode(group) {
    if (!group || !idle(avatarStatus(group))) return '';
    if (group.active === group.button) {
      if (statusPlaceholder(group)) return 'placeholder';
      if (panelMounted(group, true)) return 'mounted';
    }
    return group.active === group.tabs[0] && openAttempts >= 3 ? 'activity' : '';
  }
  function resetLoading() {
    loadingSince = 0;
    nudged = false;
  }
  function interaction(e) {
    if (!e.isTrusted) return;
    lastInteraction = Date.now();
    resetIdle();
    if (e.type !== 'click') return;
    const tab = e.target.closest?.(toggles);
    if (tab && reviewTabs()?.tabs.includes(tab)) {
      manualTab = tabName(tab) !== '批准';
      if (manualTab) lastOpen = 0;
    }
  }
  function onRestore() {
    wakeRequested = true;
    schedule();
  }
  function wake() {
    lastWake = Date.now();
    wakeRequested = false;
    // Notify page lifecycle listeners without taking focus or sending a message.
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    schedule();
  }
  // Bubble through the app root as real pointer movement would. Dispatching
  // at document skips delegated listeners mounted inside the React root.
  // Movement does not focus, click a control, or move the system cursor.
  function nudge() {
    const target = reviewTabs()?.box || document;
    const rect = target.getBoundingClientRect?.();
    const options = { bubbles: true, composed: true, buttons: 0,
      clientX: rect ? rect.left + rect.width / 2 : 0,
      clientY: rect ? rect.top + rect.height / 2 : 0 };
    if (typeof PointerEvent === 'function') target.dispatchEvent(new PointerEvent('pointermove',
      { ...options, pointerType: 'mouse', isPrimary: true }));
    target.dispatchEvent(new MouseEvent('mousemove', options));
    schedule();
  }
  // Only report fixed reason codes to the host. Never return editor contents.
  const editor = 'textarea,[contenteditable]:not([contenteditable="false"]),[role="textbox"]';
  const editorArea = 'form,[data-testid*="composer" i],[class*="composer" i],[data-uploading="true"]';
  const past = '[aria-label="批准记录"],[aria-label="审批记录"],[data-testid*="history" i]';
  const passive = 'nav,header,[role="search"],[data-hatch-avatar-host],[data-hatch-media-owner="avatar-layer"]';
  function pendingRequest(card) {
    if (!visible(card) || card.closest(past)) return false;
    const actions = [...card.querySelectorAll(controls)].some(b => visible(b) &&
      !b.matches(':disabled,[aria-disabled="true"]') && /^(允许|允许一次|接受|拒绝|使用浏览器|不使用|同意|批准)$/.test(tabName(b)));
    if (actions || card.matches('[aria-busy="true"],[data-status="pending"]')) return true;
    // A request ID also occurs on old chat messages and collapsed receipts.
    if (card.matches('[data-status="completed"],[data-status="approved"],[data-status="rejected"],[data-status="expired"]') ||
        /已允许|已批准|已拒绝|已过期|已撤销/.test(compact(card.innerText))) return false;
    return card.matches(inline + ',[data-approval-id]') || pending(card);
  }
  const chatHistory = '[aria-label="聊天消息"],[aria-label="聊天对话"],[role="log"],[data-testid*="message" i]';
  function historyPreview(el) {
    // A historical file tile may be busy before it gets an img/video element.
    // Never exempt an entire conversation, composer, request or progress meter.
    const tile = el.closest(controls);
    if (!tile || !tile.closest(chatHistory) || tile.closest(boundary + ',' + editorArea + ',' + editor) ||
        tile.querySelector('input,textarea,[contenteditable],'+boundary)) return false;
    const name = (tile.getAttribute('aria-label') || tile.innerText || '').trim();
    if (!name || name.length > 240 || /上传|发送中|生成中|处理中|upload|sending|generating/i.test(name)) return false;
    if (/^打开(?:生成的图片|动画视频|图片|视频|音频|文件)/.test(name)) return true;
    return /(?:^|[\s.])(?:md|pdf|docx?|xlsx?|pptx?|txt|csv|png|jpe?g|webp|mp4|mov|mp3|wav|zip)$/i.test(name);
  }
  function refreshBlock(group, foreground, panelOnly = false) {
    // Reconnection is not evidence of a running task. Treating it as work
    // also fabricates native task demand and blocks the guarded panel retry.
    const status = avatarStatus(group);
    if (!connecting(status) && /^(正在|努力|工作中|思考中|生成中|处理中|执行中|发送中|上传中|Working|Thinking|Generating)/i.test(status)) return 'holdTask';
    if (foreground && (lastInteraction || lastAction)) return 'holdForeground';
    if (Date.now() - Math.max(lastInteraction, lastAction) < 60000) return 'holdRecent';
    if (modal()) return 'holdDialog';
    if (window.__maamWebReplyTracker?.pending || Object.keys(window.__maamGroupJobs || {}).length) return 'holdTask';
    if (document.querySelector('[data-uploading="true"]') ||
        [...document.querySelectorAll('input[type="file"]')].some(el => el.files?.length)) return 'holdUpload';
    for (const el of document.querySelectorAll(controls)) {
      if (!visible(el)) continue;
      const name = tabName(el);
      if (/^(允许|允许一次|接受|拒绝|使用浏览器|不使用|同意)$/.test(name) && !el.closest(past) &&
          !el.matches(':disabled,[aria-disabled="true"]')) return 'holdRequest';
      if (/^(取消上传|移除附件|删除附件|移除文件|Cancelupload|Removeattachment)$/i.test(name)) return 'holdUpload';
      if (/^(停止|停止生成|停止回复|停止录音|结束通话|停止回答|Stop|Stopgenerating)$/i.test(name)) return 'holdTask';
    }
    for (const el of document.querySelectorAll(editor + ',input')) {
      if (el.tagName === 'INPUT' && !['text','email','url','tel','number'].includes(el.type)) continue;
      if (el.matches('[readonly],[aria-readonly="true"]') || el.closest('[role="search"],'+past)) continue;
      if (!visible(el) && !el.closest(editorArea) && !el.matches('textarea,[contenteditable]')) continue;
      if (panelOnly && !panelRoot(group)?.contains(el)) continue;
      if (compact(el.value ?? el.textContent) || el.querySelector('img,video,audio')) return 'holdDraft';
    }
    if ([...document.querySelectorAll(boundary)].some(pendingRequest)) return 'holdRequest';
    for (const el of document.querySelectorAll('[aria-busy="true"],progress,[role="progressbar"]')) {
      if (!visible(el)) continue;
      if (el.closest(editorArea + ',' + editor) || /上传|upload/i.test(el.getAttribute('aria-label') || '')) return 'holdUpload';
      if (el.matches('progress[value],[aria-valuenow]') && !el.closest('audio,video,' + passive)) return 'holdProgress';
      if (historyPreview(el)) continue;
      if (el.closest('[aria-label="正在加载旁聊"],[aria-label="正在加载状态详情"]') &&
          !el.closest(boundary + ',article,[role="log"],[data-testid*="message" i]')) continue;
      if (inReviewPanel(el, group) || el.closest(passive + ',' + past + ',audio,video')) continue;
      if (el.closest('[data-testid*="message" i],[role="log"],article') &&
          el.parentElement?.querySelector('img,video,audio') && !el.closest(boundary)) continue;
      return 'holdProgress';
    }
    return '';
  }
  // Pure observation used before native resource release. No clicks, wake,
  // focus transfer, text extraction or approval decisions are performed here.
  state.sleepSample = () => {
    if (state !== window.__museBoardReview || paused()) return { safe: false, running: false };
    const group = reviewTabs();
    if (!group) return { safe: false, running: false };
    const status = avatarStatus(group);
    const block = refreshBlock(group, false);
    const running = block === 'holdTask';
    // A loaded official page is an independent source of pending-work evidence
    // when the native endpoint is unavailable. Return only a boolean.
    const pendingApproval = [...document.querySelectorAll(controls)].some(button => {
      const name = label(button);
      if (name === '审核' || name === '批准') return reviewEntry(button);
      if (!names.has(name) && !button.matches('[aria-expanded="false"]')) return false;
      return usable(button) && !button.closest(excluded) && pending(button) &&
        (names.has(name) || canExpand(button));
    });
    const known = /^(已连接|Connected|空闲中|空闲|Idle)$/i.test(status);
    return { running, pending: pendingApproval, safe: known && !block && !pendingApproval, quietMs: Math.max(0, Date.now() - Math.max(lastContentChange, lastInteraction, lastAction)) };
  };
  // A reload requires a fresh native check of account identity and foreground use.
  state.recover = (expected, deadline, startup = false, foreground = false) => {
    if (!demandActive || !demandRecovery || state !== window.__museBoardReview || revision !== expected || !(Date.now() <= deadline) || paused()) return false;
    const group = reviewTabs();
    if (!group || cooling || manualTab || refreshBlock(group, foreground)) return false;
    const status = avatarStatus(group);
    const open = group.active === group.button;
    const stalled = loadingSince && Date.now() - loadingSince >= panelTimeout && open &&
      !panelMounted(group, true) && !disconnected(status);
    if (startup) {
      if (!stalled || foreground === inBackground) return false;
      if (state.status === 'viewStalled') {
        if (!foreground || !selectedRetry || !statusPlaceholder(group) || Date.now() - loadingSince < selectedTimeout) return false;
        selectedRetry = false;
      } else if (!startupRetry || firstPanelReady) return false;
      startupRetry = false;
    } else {
      if (foreground || !inBackground) return false;
      const lost = disconnectedSince && Date.now() - disconnectedSince >= 30000 && disconnected(status);
      const missing = state.status === 'panelStalled' && stalled;
      const stale = state.status === 'idleStalled' && idleCheck && Date.now() - idleCheck >= idleGrace &&
        idleMode === idleRecoveryMode(group) && idleButton === group.button &&
        idle(status) && (open ? panelMounted(group, true) : group.active === group.tabs[0] && openAttempts >= 3) &&
        Boolean(idleMode);
      if (!lost && !missing && !stale) return false;
    }
    state.status = 'refreshing';
    location.reload();
    return true;
  };
  let lastScan = 0;
  function scan() {
    clearTimeout(timer);
    lastScan = Date.now();
    timer = undefined;
    if (state !== window.__museBoardReview) return;
    state.connected = false;
    state.status = 'paused';
    if (!demandActive) {
      resetLoading(); resetIdle(); disconnectedSince = 0;
      if (paused()) return;
      const group = reviewTabs();
      state.status = inBackground ? 'standbyLoaded' : /^(已连接|Connected)$/i.test(avatarStatus(group)) ? 'pageConnected' : 'foregroundIdle';
      return;
    }
    if (paused()) {
      resetLoading();
      resetIdle();
      disconnectedSince = 0;
      return;
    }
    const group = reviewTabs();
    const status = avatarStatus(group);
    if (disconnected(status) && demandRecovery) {
      resetIdle();
      resetLoading();
      disconnectedSince ||= lastScan;
      state.status = lastScan - disconnectedSince < 30000 ? 'waking' : 'disconnected';
      if (demandRecovery && lastScan - lastWake >= 15000) wake();
      return;
    }
    disconnectedSince = 0;
    const panelOpen = group ? group.active === group.button :
      [...document.querySelectorAll('button[aria-pressed="true"],button[aria-expanded="true"],[role="button"][aria-pressed="true"],[role="button"][aria-expanded="true"]')]
        .some(el => tabName(el) === '批准' && visible(el) && !el.closest(invalidTab));
    const mounted = panelMounted(group, panelOpen);
    state.connected = Boolean(mounted && panelOpen && /^(已连接|Connected)$/i.test(status));
    if (mounted) {
      firstPanelReady = true;
      triedReopen = false;
    }
    if (!group || !panelOpen || mounted) resetLoading();
    const watchIdle = demandRecovery && inBackground && group && idle(status) && !manualTab &&
      (mounted && panelOpen || group.active === group.tabs[0]);
    // Preserve the grace period across our own brief Activity → Approval trip.
    if (!watchIdle && !(idleReopened && inBackground && group && idle(status) && !manualTab)) resetIdle();
    if (panelOpen) openAttempts = 0;
    state.status = 'waiting';
    state.paymentMention = false;
    state.manualReason = '';
    let disclosure, entry, blockedStatus;
    for (const button of document.querySelectorAll(controls)) {
      const quick = compact(button.textContent) || compact(button.getAttribute('aria-label'));
      if (!entry && /^(审核|批准)$/.test(quick) && reviewEntry(button)) entry = button;
      if (!disclosure && button.getAttribute('aria-expanded') === 'false' && canExpand(button)) {
        disclosure = button;
        continue;
      }
      if (!fullApproval && !desired(quick)) continue;
      const full = fullApproval ? fullCard(button) : undefined;
      if (fullApproval && !full) continue;
      const owner = button.closest('[data-approval-id],[data-request-id]');
      const requestId = owner?.dataset.approvalId || owner?.dataset.requestId || '';
      if (requestId && ids.has(requestId)) {
        if (visible(button) && state.status === 'waiting') state.status = 'submitted';
        continue;
      }
      const name = label(button);
      const kind = full ? 'full' : desired(name);
      if (!kind) continue;
      if (state.status === 'waiting' && visible(button) && !button.closest(excluded) && pending(button)) state.status = 'unmatched';
      const card = full || inspect(button, name, kind);
      if (!card && (state.status === 'manual' || state.status === 'choices')) {
        // One protected request must not starve independent eligible cards.
        // Restore its diagnostic after scanning the remaining requests.
        if (state.status === 'manual' || !blockedStatus) blockedStatus = state.status;
        state.status = 'waiting';
        continue;
      }
      if (!card) continue;
      const id = requestId || fullKey(card);
      if (handledCards.get(card) === id || handled.get(button) === id) {
        if (visible(button) && state.status === 'waiting') state.status = 'submitted';
        continue;
      }
      handledCards.set(card, id);
      if (requestId) {
        ids.add(requestId);
        if (ids.size > 512) ids.delete(ids.values().next().value);
      }
      handled.set(button, id);
      state.status = 'submitted';
      resetIdle();
      lastAction = lastScan;
      button.click();
      state.clicks++;
      // Re-read the live DOM after the page processes this request.
      schedule();
      return;
    }
    if (blockedStatus) {
      state.status = blockedStatus;
      // Expanding details is not consent. A fresh scan still validates the
      // newly exposed card before it can approve anything.
      if (disclosure) {
        expanded.add(disclosure);
        state.status = 'expanding';
        disclosure.click();
        schedule();
      }
      return;
    }
    // Retained external work has no verified end event. Continue observing
    // approval cards, with all wake, navigation and reload timers stopped.
    if (!demandRecovery) {
      resetLoading(); resetIdle(); disconnectedSince = 0;
      state.status = state.phase === 'recoveryExhausted' ? 'recoveryExhausted' : 'retained';
      return;
    }
    if (group) sidebarAttempts = 0;
    if (!group && !entry && !mounted) {
      const block = refreshBlock(null, false);
      if (!pendingDemand) { state.status = 'panelClosed'; return; }
      if (!inBackground || manualTab || modal() || lastScan - lastInteraction < 2500) { state.status = 'holdForeground'; return; }
      if (block && block !== 'holdRequest') { state.status = block; return; }
      const opener = panelOpener();
      if (!opener || sidebarAttempts >= 3) { state.status = 'panelUnavailable'; return; }
      state.status = 'opening';
      if (sidebarAttempts && lastScan - sidebarLastOpen < 12000) return;
      sidebarLastOpen = lastScan; sidebarAttempts++;
      opener.click(); schedule();
      return;
    }
    // Opening a summary only reveals the card. A fresh scan must validate the
    // full title, request details and both actions before approving anything.
    if (disclosure || state.status !== 'waiting') resetIdle();
    if (disclosure) {
      expanded.add(disclosure);
      state.status = 'expanding';
      disclosure.click();
      schedule();
    } else if (!panelOpen && (group || (entry && !mounted))) {
      if (state.status === 'unmatched') return;
      if (manualTab || modal() || lastScan - lastInteraction < 2500) {
        state.status = 'browsing';
        return;
      }
      const target = group?.button || entry;
      // A frozen Activity tab can ignore clicks even though its controls look enabled.
      if (watchIdle && state.status === 'waiting' && openAttempts >= 3) {
        checkIdle(group, lastScan);
        if (state.status !== 'waiting') return;
      }
      if (target.closest(':disabled,[disabled],[aria-disabled="true"],[aria-busy="true"]') ||
          getComputedStyle(target).pointerEvents === 'none') {
        state.status = 'notReady';
        return;
      }
      state.status = openAttempts >= 3 ? 'notReady' : 'opening';
      if (lastScan - lastOpen < (openAttempts >= 3 ? 60000 : 12000)) return;
      lastOpen = lastScan;
      openAttempts++;
      target.click();
      schedule();
    } else if (state.status === 'waiting' && !mounted) {
      if (!group || !panelOpen) {
        state.status = 'notReady';
        return;
      }
      // The shield can be selected while Muse still shows only placeholders.
      // Wait for actual approval content, even when the avatar says 空闲中.
      loadingSince ||= lastScan;
      const elapsed = lastScan - loadingSince;
      if (demandRecovery && !nudged && elapsed >= 8000) {
        nudged = true;
        if (lastScan - lastWake >= 8000) wake();
        // Some views listen for movement, not focus. Notify the document once,
        // without targeting a control, transferring focus or clicking anything.
        if (statusPlaceholder(group) && !manualTab && !modal() && lastScan - lastInteraction >= 8000) {
          nudge();
        }
      }
      if (elapsed < panelTimeout) state.status = 'loadingPanel';
      else if (!firstPanelReady && startupRetry) state.status = refreshBlock(group, !inBackground) || 'stalled';
      else if (elapsed >= selectedTimeout && statusPlaceholder(group) && (inBackground || selectedRetry)) {
        state.status = refreshBlock(group, !inBackground) || (cooling ? 'cooldown' :
          inBackground ? 'panelStalled' : 'viewStalled');
      } else if (!firstPanelReady && elapsed < idleTimeout + idleGrace) state.status = 'refreshFailed';
      else if (!inBackground) state.status = 'holdForeground';
      else state.status = refreshBlock(group, false) || (cooling ? 'cooldown' : 'panelStalled');
    } else if (state.status === 'waiting' && watchIdle) {
      checkIdle(group, lastScan);
    }
  }
  function schedule() {
    if (!demandActive) return;
    if (timer === undefined) timer = setTimeout(() => {
      try { scan(); } catch (_) { state.status = 'error'; }
    }, 300);
  }
  // Remount only the switcher in a parked view. The normal scan rechecks the
  // new DOM and restores the shield. No page reload and no focus transfer.
  function retryPanel(now, idlePanel = false) {
    if (!inBackground || triedReopen || (idlePanel && idleReopened) || manualTab || paused() || modal() ||
        (!idlePanel && (!loadingSince || now - loadingSince < 10000)) ||
        now - Math.max(lastInteraction, lastAction) < 60000) return;
    const group = reviewTabs();
    if (!group || group.active !== group.button || panelMounted(group, true) !== idlePanel ||
        disconnected(avatarStatus(group)) || refreshBlock(group, false, true)) return;
    if (idlePanel && (!idleMode || idleMode !== idleRecoveryMode(group) || idleButton !== group.button)) return;
    const activity = group.tabs[0];
    if ([activity, group.button].some(t => t.closest(':disabled,[disabled],[aria-disabled="true"],[aria-busy="true"]') ||
        getComputedStyle(t).pointerEvents === 'none')) return;
    triedReopen = true;
    idleReopened = true;
    lastOpen = 0;
    activity.click();
    if (!idlePanel && (selected(activity) === 'true' || !activity.isConnected)) state.status = 'opening';
    schedule();
  }
  // Only a fresh host pulse may nudge a parked, already mounted panel.
  function nudgeIdle(now) {
    if (!inBackground || cooling || idleNudged || !idleSince || now - idleSince < 8000 ||
        manualTab || paused() || !['waiting', 'idleCheck', 'holdDraft'].includes(state.status)) return;
    const group = reviewTabs();
    if (!group || group.active !== group.button || !idle(avatarStatus(group)) ||
        !panelMounted(group, true) ||
        idleMode !== idleRecoveryMode(group) || idleButton !== group.button || refreshBlock(group, false, true)) return;
    idleNudged = true;
    nudge();
  }
  // The desktop host can drive a scan even if a hidden page throttles timers.
  state.pulse = (background = false, missed = false, allowStartupRetry = true, cooldown = false, phase = '', allowIdlePanel = true, allowSelected = true, activeDemand = true, allowRecovery = true, epoch = 0, hasPending = false) => {
    const demandChanged = demandActive !== activeDemand || demandRecovery !== allowRecovery || activation !== epoch;
    if (activation !== epoch || !activeDemand || !allowRecovery) { sidebarAttempts = 0; sidebarLastOpen = 0; }
    activation = epoch; pendingDemand = hasPending;
    demandActive = activeDemand;
    demandRecovery = allowRecovery;
    if (demandChanged) {
      clearTimeout(timer); timer = undefined; resetIdle(); resetLoading();
      disconnectedSince = 0; openAttempts = 0; lastOpen = 0; triedReopen = false;
    }
    state.phase = phase;
    const canRetry = !background && allowSelected;
    const changed = demandChanged || background !== inBackground || cooling !== cooldown || selectedRetry !== canRetry;
    selectedRetry = canRetry;
    cooling = cooldown;
    inBackground = background;
    startupRetry = startupRetry && allowStartupRetry;
    const now = Date.now();
    const resumed = missed || (lastPulse && now - lastPulse > 15000);
    lastPulse = now;
    const release = background && manualTab && now - lastInteraction >= 2500;
    if (release) manualTab = false;
    try {
      if (demandActive && demandRecovery && !paused() && now - lastWake >= 10000 && (resumed || wakeRequested ||
          (background && now - lastWake >= 60000 && now - lastInteraction >= 10000))) wake();
      if (changed || release || resumed || now - lastScan >= 1500) scan();
      if (demandActive && demandRecovery && allowIdlePanel) nudgeIdle(now);
      // Only switch a mounted panel on a fresh native background check, never
      // from a delayed mutation observer that may still see the previous slot.
      if (demandActive && demandRecovery && allowIdlePanel && idleCheck && !cooling &&
          (state.status === 'idleCheck' || state.status === 'holdDraft' && idleMode === 'placeholder')) {
        retryPanel(now, true);
      } else if (demandRecovery && (state.status === 'loadingPanel' || state.status === 'holdProgress')) retryPanel(now);
    } catch (_) { state.status = 'error'; }
    return true;
  };
  for (const type of ['click','pointerdown','keydown','input']) document.addEventListener(type, interaction, true);
  for (const type of ['online','pageshow']) window.addEventListener(type, onRestore);
  // Chat output and its decorative classes cannot approve anything by
  // themselves. Keep discovery of inserted approval panels/cards, including
  // replacements inside a chat tree, and all changes within those regions.
  const passiveContent = '[role="log"],[role="feed"],article,[role="article"],pre,code,blockquote,' +
    '[data-testid*="message" i],[data-testid*="history" i]';
  const approvalRegion = boundary + ',' + side + ',[data-hatch-status-panel-card],' +
    '[aria-label="需要审核"],[aria-label="批准记录"],[aria-label="审批记录"]';
  function passiveMutation(record) {
    const el = record.target.nodeType === 1 ? record.target : record.target.parentElement;
    if (!el?.closest(passiveContent) || el.closest(approvalRegion)) return false;
    if (record.type === 'attributes' && (['data-approval-id', 'data-request-id'].includes(record.attributeName) ||
        el.querySelector(approvalRegion))) return false;
    if (record.type === 'childList') {
      for (const node of [...record.addedNodes, ...record.removedNodes]) {
        if (node.nodeType === 1 && (node.matches(approvalRegion) || node.querySelector(approvalRegion))) return false;
      }
    }
    return true;
  }
  observer = new MutationObserver(records => {
    if (records.some(record => record.type !== 'attributes' &&
        (record.target.nodeType === 1 ? record.target : record.target.parentElement)?.closest(chatHistory))) {
      lastContentChange = Date.now();
    }
    if (records.some(record => !passiveMutation(record))) schedule();
  });
  observer.observe(document.documentElement, {
    subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: ['aria-hidden', 'aria-selected', 'title', 'aria-expanded', 'aria-pressed', 'aria-label', 'aria-busy', 'aria-disabled', 'disabled', 'class', 'hidden', 'inert', 'role', 'data-testid', 'data-approval-id', 'data-request-id'],
  });
  // The native host already checks each page every four seconds. Retain this
  // independent watchdog for a missing host pulse without duplicating scans.
  interval = setInterval(() => {
    if (!lastPulse || Date.now() - lastPulse >= 10000) schedule();
  }, 4000);
  schedule();
}
