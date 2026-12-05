import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyIncoming, isAcknowledgement, normalizeForCompare } from '../lib/guards.mjs';

test('acknowledgement-only messages are recognized', () => {
  for (const text of ['OK', 'ok.', 'Okay!', 'ok, thanks!', 'Thanks a lot.', 'thank you very much!!', 'Got it. Will do.', 'Done 👍', '👍', '👍🏽', 'LGTM', 'Sounds good, thanks', 'Noted', 'roger that', 'Great work, thanks again!', '  cheers  ']) {
    assert.equal(isAcknowledgement(text), true, text);
  }
});

test('answers and requests are not acknowledgements', () => {
  for (const text of ['', '   ', 'ok do it', 'yes', 'no', 'Done. Now run the tests.', 'thanks, but please also fix the README', 'OK: what about src/index.js?', 'great, deploy it', 'ok '.repeat(60), '1', 'fine-tune the model']) {
    assert.equal(isAcknowledgement(text), false, JSON.stringify(text));
  }
});

test('normalizeForCompare ignores case, spacing and trailing punctuation', () => {
  assert.equal(normalizeForCompare('  Fix   the BUG!! '), normalizeForCompare('fix the bug'));
  assert.notEqual(normalizeForCompare('fix the bug'), normalizeForCompare('fix the bugs'));
});

const agent = (text, status = 'answered') => ({ role: 'agent', text, status });
const claude = text => ({ role: 'claude', text, status: 'final' });

test('classifyIncoming: ack, duplicate, retry after failure, echo, ping-pong, depth', () => {
  const opts = (messages, runCount = 1) => ({ messages, runCount, maxThreadDepth: 5 });
  assert.deepEqual(classifyIncoming('Thanks!', opts([])), { status: 'ack', reason: 'acknowledgement-only' });
  assert.deepEqual(classifyIncoming('Run the tests', opts([])), { status: 'queued', reason: null });

  const answered = [agent('Run the tests'), claude('All 12 tests pass.')];
  assert.equal(classifyIncoming('run the tests.', opts(answered)).reason, 'duplicate-message');
  assert.equal(classifyIncoming('Run the tests', opts([agent('Run the tests', 'queued')])).reason, 'duplicate-message', 'a re-send of a pending message is blocked');
  assert.equal(classifyIncoming('Run the tests', opts([agent('Run the tests', 'failed'), claude('[tether-bridge] timeout')])).status, 'queued', 'a failed run may be retried');
  assert.equal(classifyIncoming('All 12 tests pass.', opts(answered)).reason, 'echo-of-reply');

  const pingPong = [agent('A?'), claude('a'), agent('B?'), claude('b')];
  assert.equal(classifyIncoming('A?', opts(pingPong)).reason, 'duplicate-message');

  assert.equal(classifyIncoming('Something new', opts(answered, 5)).reason, 'thread-depth-reached');
  assert.equal(classifyIncoming('ok thanks', opts(answered, 5)).status, 'ack', 'acks are stored even past the depth limit');
});
