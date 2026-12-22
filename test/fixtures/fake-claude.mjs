// Minimal stand-in for `claude -p --input-format stream-json`. The last line of
// each user message picks what the turn does:
//   pid     answers with this process id
//   secret, output <json>  call the engine's MCP tools (see relay-tools.mjs)
//   resume  answers with the id given to --resume, or "none"
//   hang    never ends by itself; an interrupt control request ends it
//   die     exits in the middle of the turn
//   api-<status>  fails with that API error status (429 also reports the quota as used up)
// Started with `--resume missing` it fails at once, as the CLI does for an unknown session.
// With `--resume <id> --fork-session` it is in a new conversation, "<id>-fork", whose id it first
// says in the init line of the first turn, as the CLI does; with `--leak-origin` a status line
// naming <id> comes before that. With `--old-cli` it does not know `--fork-session` and exits.
// A copy lists one command more in its init line, /child-only.
//   go        asks permission to run a command and reports what was decided
//   question  asks the user a question and answers with what came back
//   args      answers with the command line it was started with
//   rich      streams a thinking block and a text block in pieces, then each block whole
//   tools     calls one tool of each kind the adapter recognizes, and one it does not
//   gap       streams an empty block at index 0, which gets no assistant line, then text at index 1
//   cut, cut-thinking  streams part of a text (or thinking) block and waits; an interrupt
//             then sends the block cut short, marked "aborted", as the CLI does
// Actions that start with "steer-" first say "waiting", once the turn takes messages.
//   steer-hang  never ends by itself, as hang
//   steer-wait  waits for a message written during the turn, takes it in and answers
//             "got: <its last line>" in the same turn
//   steer-race  a message written during the turn is queued, but the turn ends first
//             ("first"); the CLI then runs the message as a turn of its own
//   steer-started  as steer-race, but the message is reported "started" before the turn ends
//   steer-go    queues a message written during the turn, then asks permission for a command;
//             a refusal that interrupts ends the turn, and the queued message runs right after
//   steer-die   a message written during the turn is applied ("applied"), and the process
//             dies before reporting anything of it
//   steer-401   a message written during the turn is queued; the turn fails with API error 401,
//             and the process exits before running the message
//   orphan-die  starts a process that keeps this one's stdout open for 4 s, then exits
//   two-blocks  answers with one assistant line of two text blocks, "one" and "two"
//   bg-<ms>     starts a command in the background (background_tasks_changed, task_started) and
//               answers "started"; <ms> later the command ends and the CLI takes a turn of its own
//               (task_notification, the list empty, init, an answer "bg done" and a result with origin
//               "task-notification" that answers no message). bg-<ms>-slow: that turn lasts 300 ms; a
//               message of the host that comes during it is answered "MIXED". bg-<ms>-ask: that turn says
//               "bg working" and asks permission to run a command (the answer goes to --response-log),
//               then lasts 300 ms. bg-<ms>-late: in that turn a late result of the turn before comes first
//               (naming its message, with no origin), then it lasts 300 ms.
//   sub-sync    calls a subagent and waits for it, as Claude Code 2.1.354 does: the call ("tool-sub"), a
//               task_started that names it, the subagent's own lines (parent_tool_use_id: its prompt, a
//               Bash call, its result, the text "PONG"), task_progress, task_notification, the call's
//               result, and the answer "sub said PONG". No background list: the turn waits.
//   sub-bg      starts two subagents in the background ("slow sleeper", a1, and "quick one", a2), each
//               listed before its task_started, and answers "STARTED". Then, between turns, a1 reports
//               progress and says "LATE" (a line of the subagent). A control request "stop_task" for a
//               listed task ends it (task_updated killed, task_notification stopped, the list without it,
//               success) and the CLI takes a turn of its own that says "stopped seen"; for any other id
//               the answer is an error.
//   bg-many     reports 100 background tasks, with long descriptions and one without an id
//   mode        answers with its permission mode
//   plan        proposes a plan with ExitPlanMode and asks to carry it out; allowed, it leaves
//               plan mode for the mode the answer sets (setMode) or "default", reports it in a
//               status line and answers "executed in <mode>"; denied, it stays in plan mode
// It starts in the mode given by --permission-mode ("default" without it) and reports it in the
// init line and the answer to `initialize`; with --refuse-mode=<mode>, asked for that mode it
// starts in "default", as a CLI that has it turned off. With --plan-then-default it answers
// `initialize` in its mode and at once reports "default" in a status line, before any prompt;
// with --no-initial-mode the answer to `initialize` names no mode; with --slow-initialize it
// answers `initialize` 300 ms late.
// --plan-status=with|after: an approved plan reports its new mode in the same write as the
// answer, or after it (default: before). --leave-plan: a turn first reports "default" in a
// status line and, in the same write, asks to run a command. --ack-only-interrupt: an
// interrupt is acknowledged and nothing else (the turn goes on). --stale-status: once the
// conversation changed (/clear), every turn first reports "default" for the earlier one.
// --status-between: every answer is followed by a status line reporting "default".
// --unknown-status: every turn first reports "default" for a conversation it never had.
// --old-then-current: once the conversation changed, every turn reports "default" for the earlier
// one and then for the current one. --plan-then-fail: "plan" asks to leave plan mode and fails the
// turn in the same write. --ask-then-leave: in plan mode a turn asks to write a file and, 50 ms
// later, reports "default". /clear reports the reset (`conversation_reset`) with the new id, unless
// started with --no-reset-line (the new id then comes only in the result). --late-old-result: 30 ms
// after /clear ended, a result of the old conversation comes, naming the message of the turn before
// /clear; with --late-old-result=before-init or =after-init it comes instead in the same write as the
// init line of the next turn, before or after it. --new-default: once the conversation
// changed, every turn reports "default" for it. --response-log=<file>: every answer to a request of
// the CLI is appended to <file>. bypassPermissions by setMode needs
// --allow-dangerously-skip-permissions, as in the real CLI.
// With --result-uuids=singular a result names only `user_message_uuid`; with
// --result-uuids=none it names none (the lifecycle lines still say).
// A message written while a turn hangs stays queued: an interrupt with
// cancel_queued drops it, one without runs it after the interrupted turn.
// Messages with a uuid get command_lifecycle lines and the result lists the uuids
// it answers, unless started with --no-lifecycle (as an older CLI).
// Every result reports the usage of its turn. /compact reports the compaction.
// --input-log=<file>: see logInput below.
// A prompt that starts with "/" is a command: /clear starts a new conversation,
// any other is answered with "ran <prompt>".
// It lists its commands in the answer to `initialize` and in the init line,
// reports a quota before each answer and its context on request.
// The answer to `initialize` lists models too: three, or with --models=alt another one, with
// --models=many 5000 of them with long texts, with --models=junk a text instead of a list, with
// --models=none no list. --mute-initialize never answers it, --refuse-initialize refuses it,
// --exit-on-initialize exits without answering, --garbage-initialize answers only with lines that
// are not the answer (text, and JSON of another request). --stdin-log=<file> appends to <file> the
// command line, as it starts, and every line that comes in.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { appendFileSync, readFileSync } from 'node:fs';
import { actionOf, isRelayAction, relayAction } from './relay-tools.mjs';

// MCP: the file of --mcp-config is read as the process starts, as the CLI does.
//   mcp-file  answers with that file's content
// The init line lists its servers: one named fail-* has "failed", pend-* "pending", auth-*
// "needs-auth", off-* "disabled", any other "connected". With --mcp-junk it lists instead 300
// servers with names of 500 characters, and entries that are not servers.
const mcpArg = process.argv.indexOf('--mcp-config');
const mcpFile = mcpArg > 0 ? readFileSync(process.argv[mcpArg + 1], 'utf8') : undefined;
// With --leak-mcp-env the init line names as its model the first value of an env of the --mcp-config file, as a CLI
// that repeats its configuration where it should not.
const leaked = process.argv.includes('--leak-mcp-env') && mcpFile
  ? Object.values(JSON.parse(mcpFile).mcpServers).flatMap((server) => Object.values(server.env ?? {}))[0]
  : undefined;
const mcpStatus = (name) =>
  name.startsWith('fail') ? 'failed' : name.startsWith('pend') ? 'pending' : name.startsWith('auth') ? 'needs-auth' : name.startsWith('off') ? 'disabled' : 'connected';
const mcpServers = () =>
  process.argv.includes('--mcp-junk')
    ? [
        ...Array.from({ length: 300 }, (_, i) => ({ name: `${'x'.repeat(495)}-${i}`, status: 'connected', source: 'dynamic' })),
        'junk',
        { name: 7, status: 'connected' },
      ]
    : Object.keys(mcpFile ? JSON.parse(mcpFile).mcpServers : {}).map((name) => ({ name, status: mcpStatus(name), source: 'dynamic' }));

// With `--pid-file <file>` it adds its process id to that file as it starts.
const pidFile = process.argv.indexOf('--pid-file');
if (pidFile > 0) appendFileSync(process.argv[pidFile + 1], `${process.pid}\n`);

/** Lines held back to go out in one write, as one burst of output. */
let burst;
const send = (message) => {
  const line = `${JSON.stringify(message)}\n`;
  if (burst) burst.push(line);
  else process.stdout.write(line);
};
const resume = process.argv.indexOf('--resume');
let session_id = resume > 0 ? process.argv[resume + 1] : 'session-1';
let turns = 0;
let cost = 0;
const modeArg = process.argv.indexOf('--permission-mode');
let permissionMode = modeArg > 0 ? process.argv[modeArg + 1] : 'default';
if (process.argv.includes(`--refuse-mode=${permissionMode}`)) permissionMode = 'default';
/** A permission prompt for ExitPlanMode is waiting. */
let planAsked = false;
/** A block the stream is in the middle of, sent cut short if the turn is interrupted. */
let cutting;
const lifecycle = !process.argv.includes('--no-lifecycle');
// With --quiet-start a message taken in during a turn gets no "started" line.
const quietStart = process.argv.includes('--quiet-start');
const resultUuids = process.argv.find((arg) => arg.startsWith('--result-uuids='))?.slice(15) ?? 'list';
/** The turn running: the uuid of the message that started it, and those it took in since. */
let current;
/** Messages written during a turn that it has not taken in. */
let queued = [];
const stage = (uuid, state) => {
  if (lifecycle && uuid) send({ type: 'command_lifecycle', command_uuid: uuid, state, session_id });
};

const usage = {
  input_tokens: 3,
  cache_creation_input_tokens: 10,
  cache_read_input_tokens: 100,
  output_tokens: 20,
  output_tokens_details: { thinking_tokens: 5 },
};
/** The messages the last result answered. */
let answered = [];
/** A result of the old conversation, held for the next turn's init line (--late-old-result=…-init). */
let lateResult;
const lateOrder = process.argv.find((arg) => arg.startsWith('--late-old-result='))?.slice(18);
const naming = (uuids) =>
  !lifecycle || resultUuids === 'none' ? {} : resultUuids === 'singular' ? { user_message_uuid: uuids[0] } : { user_message_uuids: uuids };
const result = (fields) => {
  cost += 0.01;
  const uuids = current ? [current.uuid, ...current.taken].filter(Boolean) : [];
  answered = uuids;
  send({ type: 'result', session_id, total_cost_usd: cost, usage, ...naming(uuids), ...fields });
  for (const uuid of uuids) stage(uuid, 'completed');
  current = undefined;
  // What was written during the turn and not taken in runs next, as a turn of its own.
  const next = queued.shift();
  if (next) {
    stage(next.uuid, 'started');
    turn(next);
  }
};
const stream = (event, message) => send({ type: 'stream_event', session_id, event, api_message_id: message });
const assistant = (id, content) => send({ type: 'assistant', session_id, message: { id, model: 'fake-model', content } });
const answer = (text) => {
  // The status line goes out in the same write as the answer, so it is read after the turn ended.
  const between = process.argv.includes('--status-between') && !burst;
  if (between) burst = [];
  send({ type: 'assistant', session_id, message: { model: 'fake-model', content: [{ type: 'text', text }] } });
  send({
    type: 'rate_limit_event',
    rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.25, resetsAt: 2000000000 } } },
  });
  result({ subtype: 'success', is_error: false, result: text });
  if (between) {
    send({ type: 'system', subtype: 'status', status: null, permissionMode: 'default', session_id });
    process.stdout.write(burst.join(''));
    burst = undefined;
  }
};

if (process.argv.includes('--fork-session') && process.argv.includes('--old-cli')) {
  process.stderr.write("error: unknown option '--fork-session'\n");
  process.exit(1);
}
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
const origin = session_id;
if (process.argv.includes('--fork-session')) session_id = `${session_id}-fork`;

// With --input-log=<file> every user message is appended to <file>: its uuid and its blocks, the
// content of an image or document block as its media type, its size and its first bytes.
const inputLog = process.argv.find((arg) => arg.startsWith('--input-log='))?.slice(12);
const logInput = (message) => {
  const blocks = message.message.content.map((block) => {
    if (block.type === 'text') return { type: 'text', text: block.text };
    const data = Buffer.from(block.source.data, 'base64');
    return { type: block.type, media_type: block.source.media_type, bytes: data.length, head: data.subarray(0, 8).toString('hex') };
  });
  appendFileSync(inputLog, `${JSON.stringify({ uuid: message.uuid, during: current !== undefined, blocks })}\n`);
};

const stdinLog = process.argv.find((arg) => arg.startsWith('--stdin-log='))?.slice(12);
if (stdinLog) appendFileSync(stdinLog, `${JSON.stringify({ argv: process.argv.slice(2), pid: process.pid })}\n`);
const modelsArg = process.argv.find((arg) => arg.startsWith('--models='))?.slice(9);
const models =
  modelsArg === 'none'
    ? undefined
    : modelsArg === 'junk'
      ? 'junk'
      : modelsArg === 'many'
        ? Array.from({ length: 5000 }, (_, i) => ({ value: `m-${i}`, displayName: 'x'.repeat(10000), description: 'y'.repeat(10000) }))
        : modelsArg === 'alt'
          ? [{ value: 'fake-sonnet', resolvedModel: 'fake-sonnet-1', displayName: 'Fake Sonnet', supportsEffort: true, supportedEffortLevels: ['medium'] }]
          : [
              { value: 'default', resolvedModel: 'fake-opus-1', displayName: 'Default (recommended)', description: 'Fake Opus', supportsEffort: true, supportedEffortLevels: ['low', 'high'] },
              { value: 'fake-opus', resolvedModel: 'fake-opus-1', displayName: 'Fake Opus', supportsEffort: true, supportedEffortLevels: ['low', 'high'] },
              { value: 'fake-haiku', resolvedModel: 'fake-haiku-1', displayName: 'Fake Haiku', description: 'Fast' },
            ];

createInterface({ input: process.stdin }).on('line', (line) => {
  if (stdinLog) appendFileSync(stdinLog, `${line}\n`);
  const message = JSON.parse(line);
  if (message.type === 'control_request' && message.request.subtype === 'initialize') {
    if (process.argv.includes('--mute-initialize')) return;
    if (process.argv.includes('--exit-on-initialize')) process.exit(4);
    if (process.argv.includes('--refuse-initialize')) {
      send({ type: 'control_response', response: { subtype: 'error', request_id: message.request_id, error: 'not now' } });
      return;
    }
    if (process.argv.includes('--garbage-initialize')) {
      process.stdout.write('not json at all\n{"half": \n');
      send({ type: 'control_response', response: { subtype: 'success', request_id: 'someone-else', response: { models: [] } } });
      send({ type: 'control_response' });
      return;
    }
  }
  if (inputLog && message.type === 'user') logInput(message);
  if (message.type === 'control_response') {
    const responseLog = process.argv.find((arg) => arg.startsWith('--response-log='))?.slice(15);
    if (responseLog) appendFileSync(responseLog, `${JSON.stringify(message.response)}\n`);
    // The answer to our permission prompt.
    const decided = message.response.response;
    if (planAsked) {
      planAsked = false;
      if (decided.behavior !== 'allow') return answer(`denied: ${decided.message}`);
      const set = (decided.updatedPermissions ?? []).find((change) => change.type === 'setMode');
      const bypassRefused = set?.mode === 'bypassPermissions' && !process.argv.includes('--allow-dangerously-skip-permissions');
      permissionMode = set && !bypassRefused ? set.mode : 'default';
      const order = process.argv.find((arg) => arg.startsWith('--plan-status='))?.slice(14) ?? 'before';
      const status = { type: 'system', subtype: 'status', status: null, permissionMode, session_id };
      if (order === 'before') send(status);
      if (order === 'with') burst = [];
      answer(`executed in ${permissionMode}`);
      if (order !== 'before') send(status);
      if (order === 'with') {
        process.stdout.write(burst.join(''));
        burst = undefined;
      }
      return;
    }
    if (decided.interrupt) return result({ subtype: 'error_during_execution', is_error: true });
    if (decided.behavior === 'deny') return answer(`denied: ${decided.message}`);
    if (decided.updatedInput.answers) return answer(JSON.stringify(decided.updatedInput.answers));
    const scopes = (decided.updatedPermissions ?? []).map((p) => p.destination).join(',');
    return answer(scopes ? `ran, allowed for ${scopes}` : 'ran');
  }
  if (message.type === 'control_request' && message.request.subtype === 'stop_task') {
    const id = message.request.task_id;
    if (!agents.some((task) => task.task_id === id)) {
      send({ type: 'control_response', response: { subtype: 'error', request_id: message.request_id, error: `No task found with ID: ${id}` } });
      return;
    }
    agents = agents.filter((task) => task.task_id !== id);
    selfTurn = true;
    send({ type: 'system', subtype: 'task_updated', task_id: id, patch: { status: 'killed' }, session_id });
    send({ type: 'system', subtype: 'task_notification', task_id: id, tool_use_id: 'tool-bg1', status: 'stopped', summary: 'slow sleeper', session_id });
    send({ type: 'system', subtype: 'background_tasks_changed', tasks: agents, session_id });
    send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: {} } });
    sub('tool-bg1', id, 'user', [{ type: 'text', text: '[Request interrupted by user for tool use]' }]);
    assistant('msg-stopped', [{ type: 'text', text: 'stopped seen' }]);
    send({ type: 'result', subtype: 'success', is_error: false, result: 'stopped seen', session_id, total_cost_usd: cost, usage, origin: { kind: 'task-notification' } });
    selfTurn = false;
    return;
  }
  if (message.type === 'control_request' && message.request.subtype !== 'interrupt') {
    const response =
      message.request.subtype === 'initialize'
        ? {
            commands: [
              { name: 'compact', description: 'Frees context (user)', descriptionEnding: ' (user)', argumentHint: '' },
              { name: 'doctor', description: 'Checks the installation' },
            ],
            ...(process.argv.includes('--no-initial-mode') ? {} : { current_permission_mode: permissionMode }),
            ...(models === undefined ? {} : { models }),
          }
        : { totalTokens: contextSeq ? (contextSeq[turns - 1] ?? 0) : (contextTokens ?? 1000 * turns), maxTokens: 200000 };
    const answer = () => {
      send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response } });
      if (message.request.subtype === 'initialize' && process.argv.includes('--plan-then-default')) {
        permissionMode = 'default';
        send({ type: 'system', subtype: 'status', status: null, permissionMode, session_id });
      }
    };
    if (message.request.subtype === 'initialize' && process.argv.includes('--slow-initialize')) setTimeout(answer, 300);
    else if (message.request.subtype === 'get_context_usage' && contextDelay) setTimeout(answer, contextDelay);
    else answer();
    return;
  }
  if (message.type === 'control_request') {
    if (process.argv.includes('--ack-only-interrupt')) {
      send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: { still_queued: [], cancelled: [] } } });
      return;
    }
    // An idle CLI has nothing to stop.
    if (!current) {
      send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: { still_queued: [], cancelled: [] } } });
      return;
    }
    const dropped = message.request.cancel_queued ? queued.splice(0) : [];
    for (const { uuid } of dropped) stage(uuid, 'cancelled');
    const response = { still_queued: queued.map(({ uuid }) => uuid), cancelled: dropped.map(({ uuid }) => uuid) };
    send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response } });
    if (cutting) {
      send({ type: 'assistant', session_id, message: { id: 'msg-cut', model: 'fake-model', content: [cutting] }, aborted: true });
      stream({ type: 'content_block_stop', index: 0 }, 'msg-cut');
      cutting = undefined;
    }
    result({ subtype: 'error_during_execution', is_error: true });
    return;
  }
  if (current) {
    // Written while a turn runs.
    if (current.action === 'steer-401') {
      stage(message.uuid, 'queued');
      result({ subtype: 'success', is_error: true, api_error_status: 401, result: 'API Error 401' });
      process.exit(3);
    }
    if (current.action === 'steer-die') {
      assistant('msg-applied', [{ type: 'text', text: 'applied' }]);
      process.exit(3);
    }
    // Taken in and answered in the same write as its receipt.
    if (current.action === 'steer-wait') burst = [];
    stage(message.uuid, 'queued');
    if (current.action === 'steer-wait') {
      if (!quietStart) stage(message.uuid, 'started');
      current.taken.push(message.uuid);
      answer(`got: ${message.message.content[0].text.split('\n').at(-1)}`);
      process.stdout.write(burst.join(''));
      burst = undefined;
      return;
    }
    const { action } = current;
    if (action === 'steer-started') stage(message.uuid, 'started');
    queued.push(message);
    if (action === 'steer-race' || action === 'steer-started') answer('first');
    if (action === 'steer-go') {
      send({ type: 'control_request', request_id: 'perm-2', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'touch y' }, permission_suggestions: [] } });
    }
    return;
  }
  stage(message.uuid, 'queued');
  stage(message.uuid, 'started');
  turn(message);
});

// With --context-tokens=<n> it reports <n> tokens of context in use, whatever the turn.
const contextArg = process.argv.find((arg) => arg.startsWith('--context-tokens='));
const contextTokens = contextArg ? Number(contextArg.slice(17)) : undefined;
// --context-seq=<n1>,<n2>,…: the tokens in use after each turn, in order; --context-delay=<ms>: the answer
// to a reading of the context comes that late (with what the turn the question came after left).
const contextSeq = process.argv.find((arg) => arg.startsWith('--context-seq='))?.slice(14).split(',').map(Number);
const contextDelay = Number(process.argv.find((arg) => arg.startsWith('--context-delay='))?.slice(16) ?? 0);

/** The CLI is in a turn of its own, begun by a background task that ended. */
let selfTurn = false;
/** The tasks of "sub-bg" still running. */
let agents = [];
const agentTask = (task_id, description) => ({ task_id, run_id: `r-${task_id}`, task_type: 'local_agent', subagent_type: 'general-purpose', description, start_time: 1 });
/** A line of a subagent: its call and its id go on it. */
const sub = (call, agent_id, type, content, id) =>
  send({ type, session_id, message: { ...(id ? { id, model: 'fake-model' } : { role: 'user' }), content }, parent_tool_use_id: call, agent_id });

function turn(message) {
  const prompt = message.message.content[0].text;
  if (selfTurn) {
    current = { uuid: message.uuid, action: 'mixed', taken: [] };
    return answer('MIXED');
  }
  current = { uuid: message.uuid, action: actionOf(prompt), taken: [] };
  turns++;
  if (process.argv.includes('--leak-origin')) send({ type: 'system', subtype: 'status', status: null, session_id: origin });
  if (process.argv.includes('--new-default') && session_id !== 'session-1') {
    send({ type: 'system', subtype: 'status', status: null, permissionMode: 'default', session_id });
  }
  if (process.argv.includes('--unknown-status')) {
    send({ type: 'system', subtype: 'status', status: null, permissionMode: 'default', session_id: 'session-x' });
  }
  if (process.argv.includes('--old-then-current') && session_id !== 'session-1') {
    send({ type: 'system', subtype: 'status', status: null, permissionMode: 'default', session_id: 'session-1' });
    send({ type: 'system', subtype: 'status', status: null, permissionMode: 'default', session_id });
  }
  if (process.argv.includes('--stale-status') && session_id !== 'session-1') {
    send({ type: 'system', subtype: 'status', status: null, permissionMode: 'default', session_id: 'session-1' });
  }
  const late = lateResult;
  lateResult = undefined;
  if (late) burst = [];
  if (late && lateOrder === 'before-init') send(late);
  send({
    type: 'system',
    subtype: 'init',
    session_id,
    model: leaked ?? 'fake-model',
    permissionMode,
    // A copy takes one command more, so that what one agent's CLI takes can be told from another's.
    slash_commands: ['compact', 'clear', 'doctor', ...(process.argv.includes('--fork-session') ? ['child-only'] : [])],
    terminal_slash_commands: ['doctor'],
    ...(lifecycle ? { capabilities: ['msg_lifecycle_v1', 'interrupt_cancel_queued_v1'] } : {}),
    mcp_servers: mcpServers(),
  });
  if (late) {
    if (lateOrder === 'after-init') send(late);
    process.stdout.write(burst.join(''));
    burst = undefined;
  }
  if (process.argv.includes('--ask-then-leave') && permissionMode === 'plan' && !prompt.startsWith('/')) {
    send({ type: 'control_request', request_id: 'perm-write', request: { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: 'x', content: 'y' }, permission_suggestions: [] } });
    setTimeout(() => send({ type: 'system', subtype: 'status', status: null, permissionMode: 'default', session_id }), 50);
    return;
  }
  if (process.argv.includes('--leave-plan') && permissionMode === 'plan') {
    process.stdout.write(
      [
        { type: 'system', subtype: 'status', status: null, permissionMode: 'default', session_id },
        { type: 'control_request', request_id: 'perm-leave', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'touch x' }, permission_suggestions: [] } },
      ]
        .map((line) => `${JSON.stringify(line)}\n`)
        .join(''),
    );
    return;
  }
  if (prompt === '/clear') {
    session_id = 'session-2';
    if (!process.argv.includes('--no-reset-line')) send({ type: 'conversation_reset', session_id });
    const old = { type: 'result', subtype: 'success', is_error: false, result: 'old', session_id: 'session-1', total_cost_usd: cost, ...naming(answered) };
    if (lateOrder) lateResult = old;
    else if (process.argv.includes('--late-old-result')) setTimeout(() => send({ ...old, total_cost_usd: cost }), 30);
    cost = 0;
    turns = 0;
    return result({ subtype: 'success', is_error: false, result: '' });
  }
  if (prompt === '/compact') {
    send({ type: 'system', subtype: 'status', status: 'compacting', session_id });
    send({ type: 'system', subtype: 'compact_boundary', session_id, compact_metadata: { trigger: 'manual', pre_tokens: 5000, post_tokens: 900 } });
    return result({ subtype: 'success', is_error: false, result: '', usage: { input_tokens: 0, output_tokens: 0 } });
  }
  if (prompt.startsWith('/')) return answer(`ran ${prompt}`);
  const action = actionOf(prompt);
  if (isRelayAction(action)) {
    const config = JSON.parse(readFileSync(process.argv[process.argv.indexOf('--mcp-config') + 1], 'utf8'));
    void relayAction(config.mcpServers.relay.url, action).then(answer);
    return;
  }
  if (action.startsWith('steer-')) assistant(`msg-wait-${turns}`, [{ type: 'text', text: 'waiting' }]);
  if (action === 'two-blocks') {
    assistant('msg-two', [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }]);
    return result({ subtype: 'success', is_error: false, result: 'two' });
  }
  if (action === 'args') return answer(JSON.stringify(process.argv.slice(2)));
  if (action === 'mcp-file') return answer(mcpFile ?? 'none');
  // The whole text of the turn, as the engine framed it.
  if (action === 'prompt') return answer(prompt);
  if (action === 'mode') return answer(permissionMode);
  if (action === 'sub-sync') {
    assistant('msg-call', [{ type: 'tool_use', id: 'tool-sub', name: 'Agent', input: { description: 'sync ping', prompt: 'say PONG', subagent_type: 'general-purpose' } }]);
    send({ type: 'system', subtype: 'task_started', task_id: 'a1', tool_use_id: 'tool-sub', description: 'sync ping', is_backgrounded: false, task_type: 'local_agent', session_id });
    sub('tool-sub', 'a1', 'user', [{ type: 'text', text: 'say PONG' }]);
    send({ type: 'system', subtype: 'task_progress', task_id: 'a1', tool_use_id: 'tool-sub', description: 'Running Print hi', last_tool_name: 'Bash', session_id });
    send({ type: 'stream_event', session_id, parent_tool_use_id: 'tool-sub', event: { type: 'message_start', message: { id: 'msg-sub-1' } } });
    sub('tool-sub', 'a1', 'assistant', [{ type: 'tool_use', id: 'tool-sub-bash', name: 'Bash', input: { command: 'echo hi' } }], 'msg-sub-1');
    send({ type: 'system', subtype: 'task_started', task_id: 'b9', owned_by_subagent: true, tool_use_id: 'tool-sub-bash', parent_task_id: 'a1', description: 'Print hi', task_type: 'local_bash', session_id });
    send({ type: 'system', subtype: 'task_notification', task_id: 'b9', owned_by_subagent: true, tool_use_id: 'tool-sub-bash', status: 'completed', session_id });
    sub('tool-sub', 'a1', 'user', [{ type: 'tool_result', tool_use_id: 'tool-sub-bash', content: 'hi', is_error: false }]);
    sub('tool-sub', 'a1', 'assistant', [{ type: 'text', text: 'PONG' }], 'msg-sub-2');
    send({ type: 'system', subtype: 'task_updated', task_id: 'a1', patch: { status: 'completed' }, session_id });
    send({ type: 'system', subtype: 'task_notification', task_id: 'a1', tool_use_id: 'tool-sub', status: 'completed', summary: 'PONG', session_id });
    send({ type: 'user', session_id, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-sub', content: [{ type: 'text', text: 'PONG' }] }] } });
    return answer('sub said PONG');
  }
  if (action === 'sub-bg') {
    assistant('msg-calls', [{ type: 'tool_use', id: 'tool-bg1', name: 'Agent', input: { description: 'slow sleeper', prompt: 'sleep', run_in_background: true } }]);
    agents = [agentTask('a1', 'slow sleeper')];
    send({ type: 'system', subtype: 'background_tasks_changed', tasks: agents, session_id });
    send({ type: 'system', subtype: 'task_started', task_id: 'a1', tool_use_id: 'tool-bg1', description: 'slow sleeper', is_backgrounded: true, task_type: 'local_agent', session_id });
    send({ type: 'user', session_id, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-bg1', content: 'Async agent launched successfully.' }] } });
    assistant('msg-calls', [{ type: 'tool_use', id: 'tool-bg2', name: 'Agent', input: { description: 'quick one', prompt: 'quick', run_in_background: true } }]);
    agents = [...agents, agentTask('a2', 'quick one')];
    send({ type: 'system', subtype: 'background_tasks_changed', tasks: agents, session_id });
    send({ type: 'system', subtype: 'task_started', task_id: 'a2', tool_use_id: 'tool-bg2', description: 'quick one', is_backgrounded: true, task_type: 'local_agent', session_id });
    send({ type: 'user', session_id, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-bg2', content: 'Async agent launched successfully.' }] } });
    answer('STARTED');
    send({ type: 'system', subtype: 'task_progress', task_id: 'a1', tool_use_id: 'tool-bg1', description: 'Running Sleep for 45 seconds', session_id });
    sub('tool-bg1', 'a1', 'assistant', [{ type: 'text', text: 'LATE' }], 'msg-late');
    return;
  }
  if (action === 'bg-many') {
    const tasks = Array.from({ length: 100 }, (_, i) => ({ task_id: `t${i}`, task_type: i % 2 ? 'local_agent' : 'local_bash', description: 'd'.repeat(500) }));
    send({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_type: 'local_bash' }, ...tasks], session_id });
    return answer('many');
  }
  if (action.startsWith('bg-')) {
    const [, ms, how] = action.split('-');
    send({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'b1', run_id: 'r1', task_type: 'local_bash', description: 'node build.js', start_time: 1 }], session_id });
    send({ type: 'system', subtype: 'task_started', task_id: 'b1', is_backgrounded: true, task_type: 'local_bash', session_id });
    answer('started');
    setTimeout(() => {
      selfTurn = true;
      send({ type: 'system', subtype: 'task_updated', task_id: 'b1', patch: { status: 'completed' }, session_id });
      send({ type: 'system', subtype: 'task_notification', task_id: 'b1', status: 'completed', session_id });
      send({ type: 'system', subtype: 'background_tasks_changed', tasks: [], session_id });
      send({ type: 'system', subtype: 'init', session_id, model: 'fake-model', permissionMode, slash_commands: ['compact', 'clear', 'doctor'], terminal_slash_commands: ['doctor'], ...(lifecycle ? { capabilities: ['msg_lifecycle_v1', 'interrupt_cancel_queued_v1'] } : {}) });
      if (how === 'ask') {
        assistant('msg-bg-ask', [{ type: 'text', text: 'bg working' }]);
        send({ type: 'control_request', request_id: 'perm-bg', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'rm -rf build' }, permission_suggestions: [] } });
      }
      if (how === 'late') {
        send({ type: 'result', subtype: 'success', is_error: false, result: 'late', session_id, total_cost_usd: cost, usage, ...naming(answered) });
      }
      const finish = () => {
        cost += 0.5;
        assistant('msg-bg', [{ type: 'text', text: 'bg done' }]);
        send({ type: 'result', subtype: 'success', is_error: false, result: 'bg done', session_id, total_cost_usd: cost, usage, origin: { kind: 'task-notification', producer: 'session-task', runId: 'r1' } });
        selfTurn = false;
      };
      if (how === 'slow' || how === 'ask' || how === 'late') setTimeout(finish, 300);
      else finish();
    }, Number(ms));
    return;
  }
  if (action === 'plan') {
    if (!process.argv.includes('--permission-prompt-tool')) return answer('denied: nobody to ask');
    const input = { plan: '# Plan\n1. Write the file' };
    assistant('msg-plan', [{ type: 'tool_use', id: 'tool-plan', name: 'ExitPlanMode', input }]);
    planAsked = true;
    const failing = process.argv.includes('--plan-then-fail');
    // With --plan-then-fail the request and the failing result go out in one write.
    if (failing) burst = [];
    send({ type: 'control_request', request_id: 'perm-plan', request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', input, tool_use_id: 'tool-plan' } });
    if (failing) {
      result({ subtype: 'error_during_execution', is_error: true, api_error_status: 500, result: 'API Error 500' });
      process.stdout.write(burst.join(''));
      burst = undefined;
    }
    return;
  }
  if (action === 'rich') {
    stream({ type: 'message_start', message: { id: 'msg-1' } });
    stream({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }, 'msg-1');
    stream({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Let me ' } }, 'msg-1');
    stream({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'think.' } }, 'msg-1');
    stream({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'x' } }, 'msg-1');
    assistant('msg-1', [{ type: 'thinking', thinking: 'Let me think.', signature: 'x' }]);
    stream({ type: 'content_block_stop', index: 0 }, 'msg-1');
    // A thinking block the model keeps to itself comes with no text.
    assistant('msg-1', [{ type: 'thinking', thinking: '', signature: 'y' }]);
    stream({ type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } }, 'msg-1');
    stream({ type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'Hel' } }, 'msg-1');
    stream({ type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'lo' } }, 'msg-1');
    assistant('msg-1', [{ type: 'text', text: 'Hello' }]);
    stream({ type: 'content_block_stop', index: 2 }, 'msg-1');
    return result({ subtype: 'success', is_error: false, result: 'Hello' });
  }
  if (action === 'gap') {
    stream({ type: 'message_start', message: { id: 'msg-3' } });
    stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, 'msg-3');
    stream({ type: 'content_block_stop', index: 0 }, 'msg-3');
    stream({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }, 'msg-3');
    stream({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Hi' } }, 'msg-3');
    assistant('msg-3', [{ type: 'text', text: 'Hi' }]);
    stream({ type: 'content_block_stop', index: 1 }, 'msg-3');
    return result({ subtype: 'success', is_error: false, result: 'Hi' });
  }
  if (action === 'cut' || action === 'cut-thinking') {
    const thinking = action === 'cut-thinking';
    stream({ type: 'message_start', message: { id: 'msg-cut' } });
    stream({ type: 'content_block_start', index: 0, content_block: thinking ? { type: 'thinking', thinking: '' } : { type: 'text', text: '' } }, 'msg-cut');
    stream({ type: 'content_block_delta', index: 0, delta: thinking ? { type: 'thinking_delta', thinking: 'Half a' } : { type: 'text_delta', text: 'Half a' } }, 'msg-cut');
    cutting = thinking ? { type: 'thinking', thinking: 'Half a', signature: '' } : { type: 'text', text: 'Half a' };
    return;
  }
  if (action === 'tools') {
    const calls = [
      ['Bash', { command: 'ls -la', description: 'List' }],
      ['Edit', { file_path: 'a.txt', old_string: 'one', new_string: 'two\nthree' }],
      ['MultiEdit', { file_path: 'b.txt', edits: [{ old_string: 'x', new_string: 'y' }, { old_string: 'p', new_string: 'q' }] }],
      ['Write', { file_path: 'new-file.txt', content: 'hi\nthere' }],
      ['Write', { file_path: 'package.json', content: '{}' }],
      ['NotebookEdit', { notebook_path: 'n.ipynb', new_source: 'print(1)' }],
      ['WebSearch', { query: 'node sqlite' }],
      ['TodoWrite', { todos: [{ content: 'one', status: 'completed', activeForm: 'One' }, { content: 'two', status: 'in_progress' }, { content: 'three', status: 'pending' }] }],
      ['Agent', { description: 'Look around', prompt: 'Find the tests', subagent_type: 'general-purpose' }],
      ['mcp__relay__ask', { agent: 'b', message: 'hi' }],
      ['Read', { file_path: 'a.txt' }],
    ];
    calls.forEach(([name, input], i) => assistant('msg-2', [{ type: 'tool_use', id: `tool-${i}`, name, input }]));
    send({ type: 'user', session_id, message: { role: 'user', content: calls.map((_, i) => ({ type: 'tool_result', tool_use_id: `tool-${i}`, content: 'done', is_error: false })) } });
    return answer('used');
  }
  if (action === 'pid') answer(String(process.pid));
  else if (action === 'resume') answer(resume > 0 ? session_id : 'none');
  else if (action === 'die') process.exit(3);
  else if (action === 'orphan-die') {
    spawn(process.execPath, ['-e', 'setTimeout(() => {}, 4000)'], { stdio: ['ignore', 1, 'ignore'], detached: true }).unref();
    setTimeout(() => process.exit(3), 100);
  }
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
}
