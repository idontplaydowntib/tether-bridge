// Stand-in for the `claude` CLI in tests: it reads the prompt from stdin, records what it received, and prints a
// result object shaped like `claude -p --output-format json`. It never contacts any service and spends no usage.
// Behaviour is chosen by markers inside the agent message: FAKE:SLEEP, FAKE:FAIL, FAKE:GARBAGE, FAKE:MISSING-SESSION,
// FAKE:MAX-TURNS, FAKE:LEAK.
import { appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const argv = process.argv.slice(2);
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { stdin += chunk; });
process.stdin.on('end', async () => {
  const resumeAt = argv.indexOf('--resume');
  const resume = resumeAt >= 0 ? argv[resumeAt + 1] : null;
  if (process.env.FAKE_CLAUDE_RECORD) {
    appendFileSync(process.env.FAKE_CLAUDE_RECORD, JSON.stringify({
      argv,
      stdin,
      cwd: process.cwd(),
      pid: process.pid,
      env: { CLAUDECODE: process.env.CLAUDECODE ?? null, TETHER_HOME: process.env.TETHER_HOME ?? null, TETHER_ORCHESTRATOR_MODE: process.env.TETHER_ORCHESTRATOR_MODE ?? null }
    }) + '\n');
  }
  const m = stdin.match(/<<<AGENT_MESSAGE ([0-9a-f]+)>>>\n([\s\S]*)\n<<<END_AGENT_MESSAGE \1>>>/);
  const message = m ? m[2] : '';
  const sessionId = resume || randomUUID();
  // Shaped like the measured Claude Code 2.1.335 result: usage totals plus modelUsage.<model>.contextWindow. FAKE:BIG fills 70%.
  const big = message.includes('FAKE:BIG');
  const usage = { input_tokens: 2, cache_creation_input_tokens: big ? 100_000 : 40_000, cache_read_input_tokens: big ? 599_998 : 0, output_tokens: 4 };
  const modelUsage = { 'fake-model': { contextWindow: 1_000_000 } };
  const result = (fields) => process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: sessionId, num_turns: 1, total_cost_usd: 0, duration_ms: 5, usage, modelUsage, ...fields }));
  if (/^Write a handoff summary/.test(stdin)) { result({ result: 'HANDOFF: the agent asked for X, X is done, Y is open.' }); return; }

  if (message.includes('FAKE:SLEEP')) await new Promise(r => setTimeout(r, 60_000));
  if (message.includes('FAKE:FAIL')) { process.stderr.write('fake failure for tests\n'); process.exit(1); }
  if (message.includes('FAKE:GARBAGE')) { process.stdout.write('this is not json\n'); process.exit(0); }
  if (message.includes('FAKE:MISSING-SESSION') && resume) { process.stderr.write(`No conversation found with session ID: ${resume}\n`); process.exit(1); }
  if (message.includes('FAKE:MAX-TURNS')) {
    result({ subtype: 'error_max_turns', is_error: true, result: undefined, errors: ['Reached maximum number of turns'] });
    process.exit(1);
  }
  if (message.includes('FAKE:LEAK')) { result({ result: `here it is: ${['sk', 'ant', 'api03'].join('-')}-${'Q'.repeat(30)}` }); return; }
  result({ result: message.includes('PONG') ? 'PONG' : `fake reply to: ${message.split('\n')[0].slice(0, 80)}` });
});
