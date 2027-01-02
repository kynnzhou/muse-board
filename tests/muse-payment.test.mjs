import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { reviewPresentation } from '../src/board/review-status.ts';

const manager = readFileSync('src-tauri/src/session_manager/mod.rs', 'utf8');
const method = manager.slice(manager.indexOf('pub(crate) async fn muse_review_status('));
const probe = method.split('let js = r#"')[1].split('"#;')[0];
const sample = state => JSON.parse(vm.runInNewContext(probe, {window:{__museBoardReview:state}}));

test('approval guard reasons cross the native bridge as fixed codes only', () => {
  for (const [reason, code] of Object.entries({
    payment:'manualPayment', account:'manualAccount', permission:'manualPermission',
    unavailable:'manualUnavailable', structure:'manualStructure', protected:'manualProtected', keyword:'manualKeyword',
  })) {
    assert.deepEqual(sample({status:'manual', manualReason:reason, clicks:3, cardText:'PRIVATE_TASK', matchedText:'PRIVATE_FRAGMENT'}), [code, 3]);
    assert.ok(manager.includes('"' + code + '"'), 'native status allowlist must accept ' + code);
    const presentation = reviewPresentation(code, 3);
    assert.equal(presentation.summary, '需要处理');
    assert.equal(presentation.tone, 'warn');
    assert.doesNotMatch(presentation.title, /PRIVATE_/);
  }
});

test('unknown guard reasons and old page state retain safe compatibility', () => {
  assert.deepEqual(sample({status:'manual', manualReason:'PRIVATE_TASK'}), ['manual', 0]);
  assert.deepEqual(sample({status:'manual', paymentMention:true}), ['manualPayment', 0]);
  assert.deepEqual(sample({status:'manual', manualReason:'account', paymentMention:true}), ['manualAccount', 0]);
  assert.deepEqual(sample({status:'submitted', manualReason:'payment', paymentMention:true, clicks:1}), ['submitted', 1]);
});
