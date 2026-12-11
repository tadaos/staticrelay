// Minimal stand-in for `claude -p --input-format stream-json`. The last line of
// each user message picks what the turn does:
//   pid     answers with this process id
//   resume  answers with the id given to --resume, or "none"
//   hang    never ends by itself; an interrupt control request ends it
//   die     exits in the middle of the turn
//   api-<status>  fails with that API error status (429 also reports the quota as used up)
// Started with `--resume missing` it fails at once, as the CLI does for an unknown session.
//   go        asks permission to run a command and reports what was decided
//   question  asks the user a question and answers with what came back
import { createInterface } from 'node:readline';

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const resume = process.argv.indexOf('--resume');
const session_id = resume > 0 ? process.argv[resume + 1] : 'session-1';
let cost = 0;

const result = (fields) => {
  cost += 0.01;
  send({ type: 'result', session_id, total_cost_usd: cost, ...fields });
};
const answer = (text) => {
  send({ type: 'assistant', session_id, message: { content: [{ type: 'text', text }] } });
  result({ subtype: 'success', is_error: false, result: text });
};

if (session_id === 'missing') {
  send({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    session_id,
    errors: ['No conversation found with session ID: missing'],
    startup_failure_reason: 'resume_target_not_found',
  });
  process.exit(1);
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.type === 'control_response') {
    // The answer to our permission prompt.
    const decided = message.response.response;
    if (decided.interrupt) return result({ subtype: 'error_during_execution', is_error: true });
    if (decided.behavior === 'deny') return answer(`denied: ${decided.message}`);
    if (decided.updatedInput.answers) return answer(JSON.stringify(decided.updatedInput.answers));
    const scopes = (decided.updatedPermissions ?? []).map((p) => p.destination).join(',');
    return answer(scopes ? `ran, allowed for ${scopes}` : 'ran');
  }
  if (message.type === 'control_request') {
    send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id } });
    result({ subtype: 'error_during_execution', is_error: true });
    return;
  }
  send({ type: 'system', subtype: 'init', session_id });
  const action = message.message.content[0].text.split('\n').at(-1);
  if (action === 'pid') answer(String(process.pid));
  else if (action === 'resume') answer(resume > 0 ? session_id : 'none');
  else if (action === 'die') process.exit(3);
  else if (action.startsWith('api-')) {
    const status = Number(action.slice(4));
    if (status === 429) {
      send({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 2000000000 } });
    }
    result({ subtype: 'success', is_error: true, api_error_status: status, result: `API Error ${status}` });
  }
  else if (action === 'go' || action === 'question') {
    // Without a prompt tool the real CLI denies by itself.
    if (!process.argv.includes('--permission-prompt-tool')) return answer('denied: nobody to ask');
    const request =
      action === 'go'
        ? {
            tool_name: 'Bash',
            input: { command: 'touch x' },
            permission_suggestions: [
              { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'touch *' }], behavior: 'allow', destination: 'localSettings' },
            ],
          }
        : {
            tool_name: 'AskUserQuestion',
            input: {
              questions: [
                { question: 'Which color?', header: 'Color', options: [{ label: 'Red' }, { label: 'Blue' }], multiSelect: true },
              ],
            },
          };
    send({ type: 'control_request', request_id: 'perm-1', request: { subtype: 'can_use_tool', ...request } });
  }
});
