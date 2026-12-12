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
//   args      answers with the command line it was started with
// A prompt that starts with "/" is a command: /clear starts a new conversation,
// any other is answered with "ran <prompt>".
// It lists its commands in the answer to `initialize` and in the init line,
// reports a quota before each answer and its context on request.
import { createInterface } from 'node:readline';

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const resume = process.argv.indexOf('--resume');
let session_id = resume > 0 ? process.argv[resume + 1] : 'session-1';
let turns = 0;
let cost = 0;

const result = (fields) => {
  cost += 0.01;
  send({ type: 'result', session_id, total_cost_usd: cost, ...fields });
};
const answer = (text) => {
  send({ type: 'assistant', session_id, message: { model: 'fake-model', content: [{ type: 'text', text }] } });
  send({
    type: 'rate_limit_event',
    rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.25, resetsAt: 2000000000 } } },
  });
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
  if (message.type === 'control_request' && message.request.subtype !== 'interrupt') {
    const response =
      message.request.subtype === 'initialize'
        ? {
            commands: [
              { name: 'compact', description: 'Frees context (user)', descriptionEnding: ' (user)', argumentHint: '' },
              { name: 'doctor', description: 'Checks the installation' },
            ],
            current_permission_mode: 'default',
          }
        : { totalTokens: 1000 * turns, maxTokens: 200000 };
    send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response } });
    return;
  }
  if (message.type === 'control_request') {
    send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id } });
    result({ subtype: 'error_during_execution', is_error: true });
    return;
  }
  turns++;
  send({
    type: 'system',
    subtype: 'init',
    session_id,
    model: 'fake-model',
    permissionMode: 'default',
    slash_commands: ['compact', 'clear', 'doctor'],
    terminal_slash_commands: ['doctor'],
  });
  const prompt = message.message.content[0].text;
  if (prompt === '/clear') {
    session_id = 'session-2';
    cost = 0;
    turns = 0;
    return result({ subtype: 'success', is_error: false, result: '' });
  }
  if (prompt.startsWith('/')) return answer(`ran ${prompt}`);
  const action = prompt.split('\n').at(-1);
  if (action === 'args') return answer(JSON.stringify(process.argv.slice(2)));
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
