import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { discoveryMessage, reviewPresentation } from '../src/board/review-status.ts';

const health = {
  error: 'connect_timeout', checking: false, failures: 2,
  checkedAtMs: 1000, lastSuccessAtMs: 500, nextCheckAtMs: 601000,
};

test('discovery avoids interactive wake loops while normal task connections retain them', () => {
  const source = readFileSync('src-tauri/src/protocol_muse.rs', 'utf8');
  const start = source.indexOf('pub(crate) async fn discover_pending_approvals(');
  const discovery = source.slice(start, source.indexOf('fn discovery_report(', start));
  assert.ok(discovery.includes('connect_muse_noise_with_options(&client, proxy_url, cookie_header, false, false, Some(account_uuid))'));
  assert.match(source, /if allow_vm_wake && round % 3 == 0/);
  assert.match(source, /let attempts = if allow_vm_wake { 3 } else { 2 }/);
  assert.match(source, /let assigned = allow_vm_wake && attempt == 0;/);
  assert.ok(source.includes('connect_muse_noise_with_options(client, proxy_url, cookie_header, force_refresh_first, true, None)'));
});

test('discovery credential HTTP calls have a single request and retain the scheduler backoff', () => {
  const source = readFileSync('src-tauri/src/protocol_muse.rs', 'utf8');
  const start = source.indexOf('async fn post_muse_gateway_json(');
  const body = source.slice(start, source.indexOf('pub async fn fetch_gateway_creds(', start));
  assert.match(body, /if allow_vm_wake \{\s+return post_muse_json_with_retry/);
  assert.equal((body.match(/\.send\(\)/g) || []).length, 1);
  assert.doesNotMatch(body.slice(body.indexOf('let response')), /for |loop |sleep\(/);
  assert.match(source, /if allow_vm_wake && round < 13/);
  assert.match(source, /url\.scheme\(\) != "wss"/);
  assert.match(source, /let fresh_client = if !allow_vm_wake && attempt > 0/);
  assert.match(source, /get_cached_or_fetch_creds\(attempt_client, cookie_header, proxy_url, force_refresh_first \|\| attempt > 0, allow_vm_wake\)/);
  assert.match(source, /audit\.http_status = Some\(response\.status\(\)\.as_u16\(\)\)/);
  assert.match(source, /evict_muse_creds_cache\(cookie_header, proxy_url\);\s+return Err\(discovery_connection_error/);
  const demand = readFileSync('src-tauri/src/session_manager/muse_demand.rs', 'utf8');
  assert.match(demand, /1 => 180_000, 2 => 600_000, _ => 1_800_000/);
});

test('specific connection failures retain their reason during retry without private data', () => {
  for (const [error, reason] of [
    ['http_500', /500/], ['http_502', /502/], ['http_503', /503/], ['http_504', /504/],
    ['ws_closed', /提前断开/], ['ws_protocol', /握手响应/], ['ws_timeout', /连接超时/],
  ]) {
    assert.match(discoveryMessage({...health, error, checking:true}), reason);
    assert.match(discoveryMessage({...health, error, checking:true}), /正在复查/);
    const presentation = reviewPresentation('discoveryUnknown', 0, {...health, error, checking:true});
    assert.equal(presentation.summary, '正在复查待办');
    assert.equal(presentation.tone, 'warn');
    assert.match(presentation.title, reason);
    assert.equal(reviewPresentation('discoveryUnknown', 0, {...health, error, checking:false}).summary, '待办检查异常');
  }
});

test('discovery failure is separate from page activity and approvals', () => {
  assert.equal(reviewPresentation('discoveryUnknown', 0, health).summary, '待办检查异常');
  for (const [status, summary] of [['taskRunning', '处理中'], ['submitted', '审批处理中'], ['pageConnected', '待命']]) {
    const result = reviewPresentation(status, 3, health);
    assert.equal(result.summary, summary);
    assert.match(result.title, /待办连接建立超时/);
    assert.match(result.title, /本页已点击 3 次/);
  }
});

test('retries show checking and bounded delay with fixed privacy-safe reasons', () => {
  assert.match(discoveryMessage(health, 1000), /10 分钟后复查/);
  assert.match(discoveryMessage({...health, checking: true}, 1000), /正在复查/);
  assert.match(discoveryMessage({...health, nextCheckAtMs: 31000}, 1000), /30 秒后复查/);
  assert.match(discoveryMessage({...health, nextCheckAtMs: 1000}, 2000), /等待复查/);
  assert.doesNotMatch(discoveryMessage({...health, error: 'private-token=secret'}, 1000), /private|secret/);
  assert.match(discoveryMessage({...health, error: 'web_required'}, 1000), /官方网页/);
});

test('cleared failures and old two-field reports remain compatible', () => {
  assert.equal(discoveryMessage(), '');
  assert.match(discoveryMessage({...health, error: null}, 1000), /上次待办检查成功/);
  assert.match(discoveryMessage({...health, error: null, checking: true}, 1000), /正在检查待办/);
  assert.equal(reviewPresentation('waiting', 1).summary, '待命');
  assert.equal(reviewPresentation('timeout').summary, '连接待确认');
});

test('first pending check is displayed without a failure warning', () => {
  const first = {...health, error: null, failures: 0, checkedAtMs: 0, lastSuccessAtMs: 0};
  assert.equal(reviewPresentation('discoveryUnknown', 0, first).summary, '待办待检查');
  const checking = reviewPresentation('discoveryUnknown', 0, {...first, checking: true});
  assert.equal(checking.summary, '正在检查待办');
  assert.equal(checking.tone, '');
  assert.match(discoveryMessage({...health, error: 'rate_limit'}, 1000), /429/);
  assert.match(discoveryMessage({...health, error: 'tls'}, 1000), /安全连接校验失败/);
});
