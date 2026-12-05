// Replaces credential-shaped strings before text is stored, logged or put into a prompt.
// Pattern matching is a safety net, not a guarantee: an unusual secret format passes through unchanged.
const PATTERNS = [
  ['anthropic-key', /sk-ant-[A-Za-z0-9_-]{10,}/g],
  ['api-key', /\bsk-[A-Za-z0-9_-]{20,}/g],
  ['github-token', /\bgh[pousr]_[A-Za-z0-9]{20,}/g],
  ['github-token', /\bgithub_pat_[A-Za-z0-9_]{20,}/g],
  ['aws-key', /\bAKIA[0-9A-Z]{16}\b/g],
  ['slack-token', /\bxox[abposr]-[A-Za-z0-9-]{10,}/g],
  ['google-key', /\bAIza[0-9A-Za-z_-]{30,}/g],
  ['private-key', /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g],
  ['bearer', /\b[Bb]earer\s+[A-Za-z0-9._~+/-]{16,}=*/g]
];
const ASSIGNMENT_RE = /\b(password|passwd|pwd|secret|client_secret|api[_-]?key|access[_-]?token|auth[_-]?token)(\s*[:=]\s*)(["']?)[^\s"',;]{6,}\3/gi;

export function redact(text, extraSecrets = []) {
  let out = String(text ?? '');
  for (const secret of extraSecrets) {
    if (typeof secret === 'string' && secret.length >= 8) out = out.split(secret).join('[redacted:bridge-token]');
  }
  for (const [kind, re] of PATTERNS) out = out.replace(re, `[redacted:${kind}]`);
  out = out.replace(ASSIGNMENT_RE, (_, key, sep) => `${key}${sep}[redacted]`);
  return out;
}
