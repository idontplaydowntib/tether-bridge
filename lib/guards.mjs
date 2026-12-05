// Decides whether an incoming agent message may start a headless run.
// Acknowledgements are stored but never run; repeats, echoes and over-deep threads are stored as blocked.

const ACK_PHRASES = [
  'ok', 'okay', 'k', 'kk', 'okey', 'oki',
  'thanks', 'thank you', 'thank you very much', 'thanks a lot', 'many thanks', 'thanks again', 'thx', 'ty', 'tnx', 'cheers',
  'got it', 'gotcha', 'done', 'noted', 'ack', 'acknowledged', 'understood', 'roger', 'roger that', 'copy', 'copy that',
  'sounds good', 'great', 'perfect', 'cool', 'nice', 'fine', 'alright', 'all right', 'all good', 'good', 'received',
  'will do', 'np', 'no problem', 'awesome', 'excellent', 'confirmed', 'appreciated', 'much appreciated',
  'great work', 'good job', 'nice work', 'well done', 'looks good', 'lgtm', 'makes sense', 'sure thing',
  '👍', '🙏', '✅', '👌', '🙌', '🎉'
];
const ACK_SET = new Set(ACK_PHRASES);
const ACK_MAX_WORDS = Math.max(...ACK_PHRASES.map(p => p.split(' ').length));
const ACK_MAX_CHARS = 120;

function ackTokens(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u{1F3FB}-\u{1F3FF}\u{FE0F}\u{200D}]/gu, '')
    .replace(/(\p{Extended_Pictographic})/gu, ' $1 ')
    .replace(/[^\p{L}\p{N}\p{Extended_Pictographic}]+/gu, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
}

// True when the whole message is made of acknowledgement phrases ("OK, thanks!", "Done 👍", "Got it. Will do.").
// "ok, do it" or "yes" are answers, not acknowledgements, and return false.
export function isAcknowledgement(text) {
  const raw = String(text ?? '').trim();
  if (!raw || raw.length > ACK_MAX_CHARS) return false;
  const tokens = ackTokens(raw);
  if (!tokens.length) return false;
  const reachable = new Array(tokens.length + 1).fill(false);
  reachable[0] = true;
  for (let i = 0; i < tokens.length; i++) {
    if (!reachable[i]) continue;
    for (let n = 1; n <= ACK_MAX_WORDS && i + n <= tokens.length; n++) {
      if (ACK_SET.has(tokens.slice(i, i + n).join(' '))) reachable[i + n] = true;
    }
  }
  return reachable[tokens.length];
}

export function normalizeForCompare(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').replace(/[\s.!?…]+$/u, '').trim();
}

export const PENDING_STATUSES = new Set(['queued', 'running']);
// An identical message may be re-sent after a run that did not complete.
const RETRYABLE_STATUSES = new Set(['failed', 'interrupted', 'cancelled']);
const DUPLICATE_LOOKBACK = 3;
const ECHO_LOOKBACK = 2;

export const BLOCK_NOTES = Object.freeze({
  'acknowledgement-only': 'Stored as an acknowledgement. No run was started and no reply will come; there is nothing more to do.',
  'duplicate-message': 'Not run: this repeats an earlier message in this thread. Read the existing reply with claude_read instead of sending it again.',
  'echo-of-reply': 'Not run: this repeats Claude\'s own reply back. It needs no answer.',
  'thread-depth-reached': 'Not run: this thread reached its run limit. Start a new thread only if there is genuinely new work.'
});

// messages: the thread's messages so far (oldest first). runCount: runs already started in the thread.
export function classifyIncoming(text, { messages = [], runCount = 0, maxThreadDepth }) {
  if (isAcknowledgement(text)) return { status: 'ack', reason: 'acknowledgement-only' };
  const norm = normalizeForCompare(text);
  const agentMessages = messages.filter(m => m.role === 'agent' && m.status !== 'ack');
  for (const m of agentMessages.slice(-DUPLICATE_LOOKBACK)) {
    if (normalizeForCompare(m.text) === norm && !RETRYABLE_STATUSES.has(m.status)) return { status: 'blocked', reason: 'duplicate-message' };
  }
  for (const m of messages.filter(m => m.role !== 'agent').slice(-ECHO_LOOKBACK)) {
    if (normalizeForCompare(m.text) === norm) return { status: 'blocked', reason: 'echo-of-reply' };
  }
  if (runCount >= maxThreadDepth) return { status: 'blocked', reason: 'thread-depth-reached' };
  return { status: 'queued', reason: null };
}
