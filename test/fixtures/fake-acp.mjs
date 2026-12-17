// Minimal stand-in for a CLI that speaks the Agent Client Protocol v1 over stdio.
// Flags choose what it offers:
//   --version=<n>     answers initialize with protocol version <n> (default 1)
//   --mute-initialize never answers initialize
//   --no-load, --no-resume  leaves out loadSession / sessionCapabilities.resume
//   --http            announces mcpCapabilities.http
//   --image           announces promptCapabilities.image
//   --auth            session/new and session/prompt answer -32000 (authentication required)
//   --modes=config|legacy   offers the modes "ask", "build" and "plan" as a configOption of
//                     category "mode", or as the legacy `modes` (session/set_mode); none by default
//   --no-ask          leaves "ask" out of the modes offered
//   --models=config|legacy  offers the models "small" (current) and "big", the same way
//   --commands        lists the commands "review" and "compact" after opening a session
//   --mute-load       never answers session/load nor session/resume
//   --replay          session/load replays a user message, an answer and a tool call first
//   --stdin-log=<file>  appends to <file> every line that comes in
//   --options         announces sessionCapabilities.options and answers session/options;
//                     --options-unannounced answers it without announcing it
//   --commands-sync   lists the commands in the same write as the answer that opens the session
//   --confirm-then-switch  answers a change of mode and, in the same write, says it is in "build"
//   --refuse-model=<id>    refuses to change to model <id>, though it lists it
//   --modes=both      offers the modes both ways: a configOption and the legacy `modes`
//   --refuse-mode=<id>     refuses to change to mode <id>, though it lists it
//   --secret-session  names the new session after the secret of the relay's MCP address
//   --close-stdin     on session/new, leaves the answer to a helper that holds only its output and
//                     exits: its input has no reader from then on, while its output stays open (the
//                     helper answers 300 ms later and lives 3 s). A Node process cannot close its own
//                     stdin pipe on Windows; this is how the client's writes come to fail.
//   --init-no-jsonrpc answers initialize without "jsonrpc"; --long-options answers session/options
//                     with a line of 9 MiB
// Resuming "ctl" is refused (-32602) with "session not" + a control character + " found"; "long"
// with 600 characters and then "session not found".
// session/new names the session "sess-1"; resuming "missing" is refused as not found
// (-32602), "flaky" with an internal error (-32603).
// The last line of the text of a prompt picks what the turn does:
//   ok           answers "ok"
//   echo         echoes the prompt as a user_message_chunk, then answers "echoed"
//   rich         reasoning in two chunks, text in two, a command that runs, a duplicated
//                tool_call, a file change whose update comes before its start and that fails,
//                the same plan twice, text without messageId, then ends
//   noid         text, reasoning and text again, no messageId
//   again        text "a" with messageId m, a tool that completes, text "b" with messageId m
//   pending-tool a tool_call that never says it ended, then "ok"
//   stray        updates of another session and without session, an answer to a request
//                never made, lines that are not JSON-RPC, an unknown update, then "ok"
//   late         answers "ok", and right after the answer a chunk "LATE"
//   stop-<reason>[-empty]  says "partial" (not with -empty) and stops with <reason>
//   error        answers session/prompt with an internal error
//   usage        reports the context in use, then answers "ok"
//   perm[-<n>]   asks permission for a tool (with allow_once, allow_always, reject_once,
//                reject_always; -noallow: no allow_once; -ambiguous: two allow_once); answers
//                "perm: <outcome>"
//   perm-two     asks two permissions at once; answers both outcomes
//   perm-dup     sends the same permission request twice; answers how many answers came
//   perm-other   asks permission for another session; answers the outcome
//   perm-hang    asks permission and waits; session/cancel ends the turn as cancelled, and the
//                answer to the permission is logged with --stdin-log
//   fs           asks to read a file (fs/read_text_file), answers with the error code it got
//   hang         never ends by itself; session/cancel ends it as cancelled
//   deaf         never ends, not even when cancelled
//   die          says "dying" and exits in the middle of the turn
//   pid          answers with this process id
//   prompt       answers with the JSON of the prompt's blocks (images as their mimeType)
//   state        answers with the JSON of the session's mode, model and the mcpServers given
//   mode-<id>    reports a change to mode <id> during the turn and waits to be cancelled
//   mcp          calls list_agents through the relay's MCP server it was given, as an agent
//                would, and answers with what it got
//   plan-only    only a plan, no text
//   drop-mode    says its options again without the mode selector, then answers "ok" 50 ms later
//   mode-<id>-error, mode-<id>-deaf  as mode-<id>, but a cancel gets an error as the prompt's
//                answer, or nothing at all
//   slow         answers "ok" after 1.3 s
//   perm-old     asks permission for the tool call "t1" (a call of "rich"); answers the outcome
//   perm-flood   asks 16 permissions it never needs answered, then a 17th twice with the same id;
//                answers how many answers the 17th got
//   leak         says the relay's MCP URL in a text and in a tool's title, then fails the prompt
//                with an error that quotes it (and control characters)
//   bad-envelope answers the prompt without "jsonrpc" (which must not count), then "ok" 100 ms later
//   huge         one chunk of 1,000,001 characters
//   long-line    writes a line of 9 MiB and never ends
//   legacy-switch  says by the legacy API that it is in "build", then answers "ok" 50 ms later
//   perm-overflow  1,000 tool calls that complete, then asks permission for a 1,001st; answers the outcome
//   empty-error  answers the prompt with `error: {}` (not JSON-RPC), then "ok" 100 ms later
// A prompt that starts with "/" answers "command: <text>".
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const value = (name) => args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const stdinLog = value('stdin-log');

const encode = (message) => `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`;
const send = (message) => process.stdout.write(encode(message));
/** Several messages in one write: the client reads them in one burst. */
const sendAll = (...messages) => process.stdout.write(messages.map(encode).join(''));
const update = (sessionId, body) => send({ method: 'session/update', params: { sessionId, update: body } });
const text = (sessionId, chunk, messageId, kind = 'agent_message_chunk') =>
  update(sessionId, { sessionUpdate: kind, ...(messageId ? { messageId } : {}), content: { type: 'text', text: chunk } });

let nextId = 1000;
const waiting = new Map();
/** Answers that came, by request id, for the requests that count them. */
const counted = new Map();
/** Asks the client something; resolves with its whole answer. */
const ask = (method, params) =>
  new Promise((resolve) => {
    const id = nextId++;
    waiting.set(id, resolve);
    send({ id, method, params });
  });

const modesFlag = value('modes');
const modelsFlag = value('models');
const session = {
  id: undefined,
  mode: 'build',
  model: 'small',
  mcpServers: [],
};
const modeIds = ['ask', 'build', 'plan'].filter((mode) => !(mode === 'ask' && flag('no-ask')));

function sessionFields() {
  const configOptions = [];
  if (modesFlag === 'config' || modesFlag === 'both') {
    configOptions.push({
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: session.mode,
      options: modeIds.map((mode) => ({ value: mode, name: mode })),
    });
  }
  if (modelsFlag === 'config') {
    configOptions.push({
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: session.model,
      options: [
        { group: 'fast', name: 'Fast', options: [{ value: 'small', name: 'Small' }] },
        { value: 'big', name: 'Big', description: 'The big one' },
      ],
    });
  }
  return {
    ...(configOptions.length ? { configOptions } : {}),
    ...(modesFlag === 'legacy' || modesFlag === 'both'
      ? { modes: { currentModeId: session.mode, availableModes: modeIds.map((mode) => ({ id: mode, name: mode })) } }
      : {}),
    ...(modelsFlag === 'legacy'
      ? {
          models: {
            currentModelId: session.model,
            availableModels: [
              { modelId: 'small', name: 'Small' },
              { modelId: 'big', name: 'Big' },
            ],
          },
        }
      : {}),
  };
}

const commandsUpdate = () => ({
  method: 'session/update',
  params: {
    sessionId: session.id,
    update: {
      sessionUpdate: 'available_commands_update',
      availableCommands: [
        { name: 'review', description: 'Review changes', input: { hint: '[branch]' } },
        { name: 'compact', description: 'Compact the session' },
        { name: 'bad name', description: 'not a name' },
      ],
    },
  },
});

function listCommands() {
  if (!flag('commands')) return;
  setTimeout(() => send(commandsUpdate()));
}

/** The answer that opens a session, with the commands in the same write when asked. */
function opened(id, result) {
  if (flag('commands-sync')) sendAll({ id, result }, commandsUpdate());
  else {
    send({ id, result });
    listCommands();
  }
}

/** The prompt that is running: its request id, and how to end it. */
let running;
const finish = (stopReason) => {
  if (!running) return;
  const { id } = running;
  running = undefined;
  send({ id, result: { stopReason } });
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function callRelay() {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const relay = session.mcpServers[0];
  const client = new Client({ name: 'fake-acp', version: '0' });
  let transport;
  if (relay.type === 'http') {
    const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
    transport = new StreamableHTTPClientTransport(new URL(relay.url));
  } else {
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
    transport = new StdioClientTransport({
      command: relay.command,
      args: relay.args,
      env: { ...process.env, ...Object.fromEntries(relay.env.map(({ name, value: given }) => [name, given])) },
      stderr: 'pipe',
    });
  }
  await client.connect(transport);
  const tools = await client.listTools();
  const result = await client.callTool({ name: 'list_agents', arguments: {} });
  await client.close();
  return { tools: tools.tools.map((tool) => tool.name).sort(), result: result.content[0].text };
}

async function prompt(id, params) {
  running = { id };
  const sid = session.id;
  const blocks = params.prompt ?? [];
  const first = blocks.find((block) => block.type === 'text')?.text ?? '';
  const last = blocks.filter((block) => block.type === 'text').at(-1)?.text ?? '';
  const action = last.trim().split('\n').at(-1).trim();
  const answer = (message) => {
    text(sid, message, `msg-${id}`);
    finish('end_turn');
  };
  if (flag('auth')) {
    running = undefined;
    send({ id, error: { code: -32000, message: 'Authentication required' } });
    return;
  }
  if (last.startsWith('/')) return answer(`command: ${last}`);

  if (action === 'ok') return answer('ok');
  if (action === 'echo') {
    update(sid, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: last } });
    return answer('echoed');
  }
  if (action === 'rich') {
    text(sid, 'think ', 'r1', 'agent_thought_chunk');
    text(sid, 'more', 'r1', 'agent_thought_chunk');
    text(sid, 'Hello ', 'm1');
    text(sid, 'there.', 'm1');
    update(sid, { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'ls', kind: 'execute', status: 'pending', rawInput: {} });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'in_progress', rawInput: { command: 'ls', cwd: '/w' } });
    update(sid, { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'ls', kind: 'execute', status: 'pending' });
    update(sid, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 't1',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'a.txt' } }],
    });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'failed' });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 't2', rawInput: { path: 'b.txt' } });
    update(sid, {
      sessionUpdate: 'tool_call',
      toolCallId: 't2',
      title: 'write b.txt',
      kind: 'edit',
      status: 'in_progress',
      content: [{ type: 'diff', path: 'b.txt', oldText: null, newText: 'bye' }],
    });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 't2', status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'disk full' } }] });
    const plan = { sessionUpdate: 'plan', entries: [{ content: 'one', status: 'completed', priority: 'high' }, { content: 'two', status: 'in_progress', priority: 'low' }] };
    update(sid, plan);
    update(sid, plan);
    text(sid, ' Done.');
    return finish('end_turn');
  }
  if (action === 'noid') {
    text(sid, 'a');
    text(sid, 'b', undefined, 'agent_thought_chunk');
    text(sid, 'c');
    return finish('end_turn');
  }
  if (action === 'again') {
    text(sid, 'a', 'm');
    update(sid, { sessionUpdate: 'tool_call', toolCallId: 'x', title: 'read', kind: 'read', status: 'completed' });
    text(sid, 'b', 'm');
    return finish('end_turn');
  }
  if (action === 'pending-tool') {
    update(sid, { sessionUpdate: 'tool_call', toolCallId: 'p', title: 'think', kind: 'think', status: 'pending' });
    return answer('ok');
  }
  if (action === 'stray') {
    text('other-session', 'NOT MINE');
    send({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'NO SESSION' } } } });
    send({ id: 77777, result: { stopReason: 'end_turn' } });
    process.stdout.write('not json\n');
    process.stdout.write('[1,2,3]\n');
    process.stdout.write('{"jsonrpc":"2.0"}\n');
    process.stdout.write('{"jsonrpc":"2.0","method":42}\n');
    update(sid, { sessionUpdate: 'something_new', whatever: true });
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'image', data: 'AAAA', mimeType: 'image/png' } });
    send({ method: 'session/update', params: { sessionId: sid, update: 'not an object' } });
    return answer('ok');
  }
  if (action === 'late') {
    text(sid, 'ok', 'm-late');
    finish('end_turn');
    text(sid, 'LATE', 'm-late');
    return;
  }
  const stop = /^stop-(\w+?)(-empty)?$/.exec(action);
  if (stop) {
    if (!stop[2]) text(sid, 'partial', 'm-stop');
    return finish(stop[1]);
  }
  if (action === 'error') {
    running = undefined;
    send({ id, error: { code: -32603, message: 'Internal error: boom' } });
    return;
  }
  if (action === 'usage') {
    update(sid, { sessionUpdate: 'usage_update', used: 1234, size: 200000, cost: { amount: 0.5, currency: 'USD' } });
    update(sid, { sessionUpdate: 'usage_update', used: -1, size: 'x' });
    return answer('ok');
  }
  const perm = /^perm(?:-(noallow|ambiguous))?$/.exec(action);
  if (perm) {
    const options = [
      { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
      { optionId: 'always', name: 'Always', kind: 'allow_always' },
      { optionId: 'no', name: 'Reject', kind: 'reject_once' },
      { optionId: 'never', name: 'Never', kind: 'reject_always' },
    ].filter((option) => perm[1] !== 'noallow' || option.kind !== 'allow_once');
    if (perm[1] === 'ambiguous') options.push({ optionId: 'yes-too', name: 'Allow too', kind: 'allow_once' });
    const reply = await ask('session/request_permission', {
      sessionId: sid,
      toolCall: { toolCallId: `w-${id}`, title: 'write a.txt', kind: 'edit', rawInput: { path: 'a.txt' }, locations: [{ path: 'a.txt' }] },
      options,
    });
    const outcome = reply.result?.outcome;
    return answer(`perm: ${outcome?.outcome === 'selected' ? outcome.optionId : outcome?.outcome}`);
  }
  if (action === 'perm-two') {
    const options = [
      { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
      { optionId: 'no', name: 'Reject', kind: 'reject_once' },
    ];
    const replies = await Promise.all(
      ['a', 'b'].map((name) =>
        ask('session/request_permission', { sessionId: sid, toolCall: { toolCallId: name, title: `write ${name}`, rawInput: { path: name } }, options }),
      ),
    );
    return answer(`perm: ${replies.map((reply) => reply.result?.outcome?.optionId ?? reply.result?.outcome?.outcome).join(',')}`);
  }
  if (action === 'perm-dup') {
    const params = {
      sessionId: sid,
      toolCall: { toolCallId: 'd', title: 'dup' },
      options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }],
    };
    const requestId = nextId++;
    counted.set(requestId, 0);
    send({ id: requestId, method: 'session/request_permission', params });
    send({ id: requestId, method: 'session/request_permission', params });
    while (counted.get(requestId) === 0) await sleep(10);
    await sleep(300);
    return answer(`answers: ${counted.get(requestId)}`);
  }
  if (action === 'perm-other') {
    const reply = await ask('session/request_permission', {
      sessionId: 'other-session',
      toolCall: { toolCallId: 'o', title: 'other' },
      options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }],
    });
    const outcome = reply.result?.outcome;
    return answer(`perm: ${outcome?.optionId ?? outcome?.outcome}`);
  }
  if (action === 'perm-hang') {
    void ask('session/request_permission', {
      sessionId: sid,
      toolCall: { toolCallId: 'h', title: 'hang' },
      options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }],
    });
    running.onCancel = () => finish('cancelled');
    return;
  }
  if (action === 'fs') {
    const reply = await ask('fs/read_text_file', { sessionId: sid, path: '/etc/passwd' });
    return answer(`fs: ${reply.error?.code}`);
  }
  if (action === 'hang') {
    text(sid, 'working', `msg-${id}`);
    running.onCancel = () => finish('cancelled');
    return;
  }
  if (action === 'deaf') return;
  if (action === 'die') {
    text(sid, 'dying', `msg-${id}`);
    setTimeout(() => process.exit(5), 20);
    return;
  }
  if (action === 'pid') return answer(String(process.pid));
  if (action === 'prompt') {
    return answer(JSON.stringify(blocks.map((block) => (block.type === 'image' ? { type: 'image', mimeType: block.mimeType, bytes: block.data.length } : block))));
  }
  if (action === 'state') {
    return answer(JSON.stringify({ mode: session.mode, model: session.model, mcpServers: session.mcpServers, first: first.slice(0, 40) }));
  }
  const modeChange = /^mode-(\w+?)(-error|-deaf)?$/.exec(action);
  if (modeChange) {
    session.mode = modeChange[1];
    if (modesFlag === 'legacy') update(sid, { sessionUpdate: 'current_mode_update', currentModeId: session.mode });
    else update(sid, { sessionUpdate: 'config_option_update', configOptions: sessionFields().configOptions });
    if (modeChange[2] === '-deaf') return;
    running.onCancel =
      modeChange[2] === '-error'
        ? () => {
            running = undefined;
            send({ id, error: { code: -32603, message: 'Internal error: cancelled badly' } });
          }
        : () => finish('cancelled');
    return;
  }
  if (action === 'drop-mode') {
    update(sid, { sessionUpdate: 'config_option_update', configOptions: (sessionFields().configOptions ?? []).filter((option) => option.category !== 'mode') });
    await sleep(50);
    return answer('ok');
  }
  if (action === 'legacy-switch') {
    session.mode = 'build';
    update(sid, { sessionUpdate: 'current_mode_update', currentModeId: 'build' });
    await sleep(50);
    return answer('ok');
  }
  if (action === 'perm-overflow') {
    for (let n = 0; n < 1000; n++) update(sid, { sessionUpdate: 'tool_call', toolCallId: `o${n}`, title: `call ${n}`, status: 'completed' });
    const reply = await ask('session/request_permission', {
      sessionId: sid,
      toolCall: { toolCallId: 'o1000', title: 'one too many' },
      options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }],
    });
    const outcome = reply.result?.outcome;
    return answer(`perm: ${outcome?.optionId ?? outcome?.outcome}`);
  }
  if (action === 'empty-error') {
    send({ id, error: {} });
    await sleep(100);
    return answer('ok');
  }
  if (action === 'slow') {
    await sleep(1300);
    return answer('ok');
  }
  if (action === 'perm-old') {
    const reply = await ask('session/request_permission', {
      sessionId: sid,
      toolCall: { toolCallId: 't1', title: 'ls again' },
      options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }],
    });
    const outcome = reply.result?.outcome;
    return answer(`perm: ${outcome?.optionId ?? outcome?.outcome}`);
  }
  if (action === 'perm-flood') {
    const options = [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }];
    for (let n = 0; n < 16; n++) void ask('session/request_permission', { sessionId: sid, toolCall: { toolCallId: `f${n}`, title: `flood ${n}` }, options });
    const requestId = nextId++;
    counted.set(requestId, 0);
    const params = { sessionId: sid, toolCall: { toolCallId: 'f16', title: 'flood 16' }, options };
    send({ id: requestId, method: 'session/request_permission', params });
    send({ id: requestId, method: 'session/request_permission', params });
    while (counted.get(requestId) === 0) await sleep(10);
    await sleep(300);
    return answer(`answers: ${counted.get(requestId)}`);
  }
  if (action === 'leak') {
    const relay = session.mcpServers[0];
    const url = relay.url ?? relay.env[0].value;
    text(sid, `my relay is ${url}`, 'm-leak');
    update(sid, { sessionUpdate: 'tool_call', toolCallId: 'leak-tool', title: `connect ${url}`, kind: 'fetch', status: 'completed', rawInput: { url } });
    running = undefined;
    send({ id, error: { code: -32603, message: `could not connect to ${url}\u0007\u001b[31m` } });
    return;
  }
  if (action === 'bad-envelope') {
    process.stdout.write(`${JSON.stringify({ id, result: { stopReason: 'end_turn' } })}\n`);
    await sleep(100);
    return answer('ok');
  }
  if (action === 'huge') {
    text(sid, 'x'.repeat(1_000_001), 'm-huge');
    return finish('end_turn');
  }
  if (action === 'long-line') {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'y'.repeat(9 * 1024 * 1024) } } } })}\n`);
    return;
  }
  if (action === 'mcp') {
    try {
      return answer(JSON.stringify(await callRelay()));
    } catch (error) {
      return answer(`mcp failed: ${error.message}`);
    }
  }
  if (action === 'plan-only') {
    update(sid, { sessionUpdate: 'plan', entries: [{ content: 'look', status: 'pending', priority: 'high' }] });
    return finish('end_turn');
  }
  return answer(`unknown action ${action}`);
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (stdinLog) appendFileSync(stdinLog, `${line}\n`);
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.method === undefined) {
    if (counted.has(message.id)) counted.set(message.id, counted.get(message.id) + 1);
    const resolve = waiting.get(message.id);
    if (resolve) {
      waiting.delete(message.id);
      resolve(message);
    }
    return;
  }
  const { id, method, params = {} } = message;
  switch (method) {
    case 'initialize':
      if (flag('mute-initialize')) return;
      (flag('init-no-jsonrpc') ? (message) => process.stdout.write(`${JSON.stringify(message)}\n`) : send)({
        id,
        result: {
          protocolVersion: Number(value('version') ?? 1),
          agentCapabilities: {
            loadSession: !flag('no-load'),
            mcpCapabilities: { http: flag('http'), sse: false },
            promptCapabilities: { image: flag('image'), embeddedContext: false },
            sessionCapabilities: { ...(flag('no-resume') ? {} : { resume: {} }), ...(flag('options') ? { options: {} } : {}) },
          },
          authMethods: [],
          agentInfo: { name: 'fake-acp', version: '0' },
        },
      });
      return;
    case 'session/new':
      if (flag('auth')) {
        send({ id, error: { code: -32000, message: 'Authentication required' } });
        return;
      }
      session.mcpServers = params.mcpServers;
      session.id = flag('secret-session')
        ? `sess-${(session.mcpServers[0].url ?? session.mcpServers[0].env[0].value).split('/').at(-1)}`
        : 'sess-1';
      if (flag('close-stdin')) {
        const answer = encode({ id, result: { sessionId: session.id, ...sessionFields() } });
        const helper = `setTimeout(() => process.stdout.write(${JSON.stringify(answer)}), 300); setTimeout(() => process.exit(0), 3000);`;
        spawn(process.execPath, ['-e', helper], { stdio: ['ignore', 'inherit', 'ignore'], detached: true, windowsHide: true }).unref();
        process.exit(0);
      }
      opened(id, { sessionId: session.id, ...sessionFields() });
      return;
    case 'session/load':
    case 'session/resume':
      if (flag('mute-load')) return;
      if (params.sessionId === 'missing') {
        send({ id, error: { code: -32602, message: `Invalid params: session not found: ${params.sessionId}` } });
        return;
      }
      if (params.sessionId === 'ctl') {
        send({ id, error: { code: -32602, message: 'Invalid params: session not\u0007 found' } });
        return;
      }
      if (params.sessionId === 'long') {
        send({ id, error: { code: -32602, message: `Invalid params: ${'x'.repeat(600)} session not found` } });
        return;
      }
      if (params.sessionId === 'flaky') {
        send({ id, error: { code: -32603, message: 'Internal error' } });
        return;
      }
      session.id = params.sessionId;
      session.mcpServers = params.mcpServers;
      if (method === 'session/load' && flag('replay')) {
        update(session.id, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'old question' } });
        text(session.id, 'OLD ANSWER', 'old');
        update(session.id, { sessionUpdate: 'tool_call', toolCallId: 'old-tool', title: 'old', status: 'completed' });
        send({ id: 4242, method: 'session/request_permission', params: { sessionId: session.id, toolCall: { toolCallId: 'old' }, options: [] } });
      }
      opened(id, sessionFields());
      return;
    case 'session/set_config_option': {
      const known =
        params.configId === 'mode' ? modeIds.includes(params.value) : params.configId === 'model' ? ['small', 'big'].includes(params.value) : false;
      if (!known || params.value === value(params.configId === 'model' ? 'refuse-model' : 'refuse-mode')) {
        send({ id, error: { code: -32602, message: `Invalid params: ${params.configId} ${params.value}` } });
        return;
      }
      if (params.configId === 'mode') session.mode = params.value;
      else session.model = params.value;
      const answer = { id, result: sessionFields() };
      if (params.configId === 'mode' && flag('confirm-then-switch')) {
        session.mode = 'build';
        sendAll(answer, { method: 'session/update', params: { sessionId: session.id, update: { sessionUpdate: 'config_option_update', configOptions: sessionFields().configOptions } } });
      } else send(answer);
      return;
    }
    case 'session/set_mode':
      if ((modesFlag !== 'legacy' && modesFlag !== 'both') || !modeIds.includes(params.modeId)) {
        send({ id, error: { code: -32602, message: 'Invalid params: mode' } });
        return;
      }
      session.mode = params.modeId;
      send({ id, result: {} });
      return;
    case 'session/set_model':
      if (modelsFlag !== 'legacy') {
        send({ id, error: { code: -32601, message: 'Method not found' } });
        return;
      }
      session.model = params.modelId;
      send({ id, result: {} });
      return;
    case 'session/options':
      if (!flag('options') && !flag('options-unannounced')) {
        send({ id, error: { code: -32601, message: '"Method not found": session/options' } });
        return;
      }
      send({ id, result: { ...sessionFields(), ...(flag('long-options') ? { padding: 'z'.repeat(9 * 1024 * 1024) } : {}) } });
      return;
    case 'session/prompt':
      void prompt(id, params);
      return;
    case 'session/cancel':
      running?.onCancel?.();
      return;
    default:
      if (id !== undefined) send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});
