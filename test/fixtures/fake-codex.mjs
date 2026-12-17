// Minimal stand-in for `codex app-server`. The last line of the prompt picks
// what the turn does:
//   go    asks to run a command and reports what was decided ("cancel" leaves the turn hanging)
//   req-thread   asks to run a command for another thread
//   req-old      asks to run a command for the previous turn
//   req-legacy-thread  asks in the old form for another conversation
//   req-early    sends turn/started, a command item and its approval request, and answers
//                turn/start only once the request is answered
//   legacy-early asks in the old form (no turnId) before it answers turn/start, which it
//                answers only once the request is answered
//   elicit-early asks a question of another MCP server (turnId null) the same way
//   req-foreign  asks, before it answers turn/start, for a turn that is not this one; answers
//                turn/start 100 ms later and ends this turn with "foreign: <decision>" once
//                the request is answered
//   patch-early-<file>  starts a change of <file> and asks to apply it before it answers
//         turn/start, as Codex may
//   patch-unknown  answers turn/start, then asks to apply a change of an item it never started
//   done-then-legacy, done-then-elicit  answer "ok", end the turn and, in the same write, ask in
//                the old form (no turnId) or ask a question of another MCP server (turnId null)
//   unanswered-done-then-legacy, unanswered-done-then-req, unanswered-legacy-then-done  as
//                done-then-legacy, but turn/start is answered only 50 ms after that write; "req"
//                asks in the current form, naming the turn that ended; "legacy-then-done" asks
//                before the turn/completed, in the same write
//   stale-then-legacy, foreign-then-legacy, goal-then-legacy  before it answers turn/start, a
//                turn/completed of the previous turn (late), of a turn of another thread, or of a turn
//                of this thread the client never heard of (as for /goal), and, in the same write, a
//                request in the old form; turn/start is answered once the request is
//   net-<host>  asks for network access to <host>, as Codex does: no command and no cwd, the
//         destination in `networkApprovalContext`, the same reason for every host
//   question  asks the user a question and answers with what came back
//   pid   answers with this process id
//   secret, output <json>  call the engine's MCP tools (see relay-tools.mjs)
//   hang  never ends by itself; `turn/interrupt` ends it as interrupted
//   die   exits in the middle of the turn
//   fail-<codexErrorInfo>  fails the turn with that error (after reporting a used-up quota)
// Resuming the thread "missing" is refused.
// `thread/fork` of a thread makes "<thread>-fork", which comes with the totals of the thread it
// copies (those of `--state`, else 500 tokens). `thread/started` and a count of them come before
// the answer, or after it with `--fork-late`; with `--fork-silent` no count comes, as from Codex
// 0.175.0. Forking "missing" is refused; with `--no-fork` the method is unknown.
//   retry  says it is reconnecting (an `error` it will retry by itself), then answers "ok"
//   mute  never answers `turn/start`
//   policy       answers with the policies, reviewer, effort and collaboration mode sent in `turn/start`
//   thread       answers with what `thread/start` (or `thread/resume`) set and whether `initialize`
//                asked for the experimental API
// A turn/start with `collaborationMode` sets the thread's mode until another says otherwise, as
// Codex does; it is refused without the experimental API. In plan mode a turn (but "policy" and
// "thread", which still answer) writes a plan in two
// pieces, ends with the `plan` item and says nothing else; with "hang" it writes one piece and hangs.
// With `--no-reviewer` a thread/start, thread/resume or turn/start with approvalsReviewer
// "auto_review" is refused (with `--no-reviewer=turn`, only a turn/start), and with
// `--no-plan` one with `collaborationMode`, as a Codex without them would. With `--no-experimental`
// an `initialize` that asks for the experimental API is refused.
//   usage        reports token usage and quotas, then answers "ok"
// `thread/compact/start` runs a turn that says nothing.
//   burst        answers and ends the turn in one write, before the client knows its id
//   late-start   first sends a late `turn/started` of the previous turn, answers
//                `turn/start` 300 ms later and then never ends by itself
//   legacy-exec  asks to run a command in the old request form
//   legacy-patch asks to apply a patch in the old request form
//   rich         streams a reasoning summary in two parts and a message in pieces,
//                runs one item of each tool kind, updates the plan, reports a model
//                reroute and two token counts
//   late-usage   reports the tokens of the previous turn after it ended, then answers "ok"
//   spend        spends 100 tokens in and 10 out, then answers "ok"
//   resend       sends the thread's counts again with nothing spent, as a quota update
//                does, then spends 20 in and 2 out and answers "ok"
//   spend-hang   spends 7 in and 1 out, then never ends by itself
//   spend-20     spends 20 in and 2 out, then answers "ok"
//   early-count  sends turn/started and a count of 100 in, 10 out before answering
//                turn/start, as the server may; then spends 20 in, 2 out and answers "ok"
//   goal-before, goal-after  a turn Codex runs on its own (as for /goal) spends 40 in, 4 out
//                and ends in the same burst of output as the answer to turn/start, before
//                or after it; then this turn spends 20 in, 2 out and answers "ok"
//   interleave   spends 30 in, 3 out; a count of the previous turn (10 in, 1 out, spent
//                meanwhile) comes in between; then 20 in, 2 out more, and answers "ok"
//   old-repeat   an old count of the previous turn comes again (20 in, 2 out under the
//                total), then this turn spends 20 in, 2 out and answers "ok"
//   other-threads  reports counts of 70 other threads, then spends 100 in, 10 out and answers "ok"
// Actions that start with "steer-" first say "waiting", once turn/start is answered.
//   steer-burst  takes in a `turn/steer` and ends, all in the same burst of output as the answer
//   steer-wait   waits for `turn/steer`, takes it in and answers "got: <its last line>"
//   steer-race   ends in the same burst of output as the refusal of a `turn/steer`
//                that came too late ("first")
//   steer-late   takes in a `turn/steer` and ends the turn before answering the request, all
//                in one burst ("got: <its last line>")
//   steer-die    exits as a `turn/steer` comes, answering nothing
//   steer-ack    answers `turn/steer` with success, then ends the turn ("first") without taking it in
//   steer-silent takes in a `turn/steer` and ends the turn, but never answers the request
//   steer-refuse-note  refuses `turn/steer` (-32600) and says "note" in the same burst
//   steer-refuse refuses `turn/steer` as for another turn, then answers "refused"
// `turn/steer` for a turn that is not running is refused with -32600, as Codex does.
// `thread/start` names the thread after `config.fake_thread` when given.
// With `--state <file>` the counts are kept in that file. A resumed thread starts
// from them, as Codex restores them from the thread's record, and sends them again
// right after the answer to `thread/resume`, as Codex 0.175.0 does (`--no-replay`
// leaves that out, as Codex does when it cannot tell which turn they belong to).
// Token counts are thread-wide totals that grow across turns, as Codex's do.
// With `--answer-log=<file>` every answer to a request of the server is appended to <file>.
// Started with `--mute-initialize` it never answers `initialize`; with
// `--slow-compact` a compaction only ends when interrupted; with `--compact-foreign` it first asks,
// before its turn/started, for a turn that is not it, and ends once that request is answered.
// A turn that follows an interrupted one first replays a late event of the old
// turn, which the client must ignore. `turn/interrupt` for a turn other than the
// running one is refused and changes nothing.
// `model/list` answers with two models and a hidden one; with --models=pages in three pages,
// --models=alt another list, --models=many 5000 models with long texts, --models=junk a text
// instead of a list (after lines that are not the answer), --models=unknown-code the JSON-RPC
// refusal of a method that does not exist (-32601, "unknown method"), --models=dropped 200 models
// whose ids are too long and then a valid one, --models=repeats a first page of 200
// copies of one model and a second page with another, --models=endless a cursor on every page, --models=unknown an error, as a
// Codex without the method, --models=mute never. --mute-initialize, as above. --stdin-log=<file>
// appends to <file> the command line, as it starts, and every line that comes in.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { actionOf, isRelayAction, relayAction } from './relay-tools.mjs';

// MCP: once a thread is started or resumed, each server of its config (`mcp_servers.<name>.command`
// or `.url`, but the engine's own and those with `enabled` false) reports "starting", then "ready";
// one named fail-* reports "failed", with an error that quotes its env and headers, as a CLI
// that repeats its config may. With --mcp-early they come before the answer. With --mcp-junk
// 100 more servers report, with names and errors of 2000 characters. With --config-error the
// thread is refused with an error that quotes its whole config.
const mcpStartup = (config = {}) => {
  const names = new Set();
  for (const key of Object.keys(config)) {
    const match = /^mcp_servers\.([^.]+)\.(command|url)$/.exec(key);
    if (match && match[1] !== 'relay' && config[`mcp_servers.${match[1]}.enabled`] !== false) names.add(match[1]);
  }
  const status = (name, state, error = null) =>
    send({ method: 'mcpServer/startupStatus/updated', params: { threadId, name, environmentId: null, status: state, durationMs: null, error, failureReason: null } });
  for (const name of names) status(name, 'starting');
  for (const name of names) {
    if (!name.startsWith('fail')) status(name, 'ready');
    else {
      const env = JSON.stringify({ ...config[`mcp_servers.${name}.env`], ...config[`mcp_servers.${name}.http_headers`] });
      status(name, 'failed', `MCP client for \`${name}\` failed to start with ${env}`);
    }
  }
  if (process.argv.includes('--mcp-junk')) {
    for (let i = 0; i < 100; i++) status(`${'y'.repeat(1990)}-${i}`, 'failed', 'e'.repeat(2000));
  }
};

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
let threadId = 'thread-1';
let turns = 0;
let interrupted;
let running;
/** The turn that has not completed yet, and what it does. */
let active;
let activeAction;
/** What initialize, thread/start and the turns set. */
let experimental = false;
let threadSettings;
/** turn/start held back until a request is answered (req-early), and what ends the turn then. */
let heldStart;
let onAnswer;
let threadMode = 'default';

const say = (turnId, text) =>
  send({ method: 'item/completed', params: { turnId, item: { type: 'agentMessage', id: `msg-${turnId}`, text } } });
const complete = (turnId, status = 'completed') => {
  if (active === turnId) active = undefined;
  send({ method: 'turn/completed', params: { turn: { id: turnId, status, error: null } } });
};
const COUNTS = ['totalTokens', 'inputTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'outputTokens', 'reasoningOutputTokens'];
const stateFile = process.argv.includes('--state') ? process.argv[process.argv.indexOf('--state') + 1] : undefined;
let total = Object.fromEntries(COUNTS.map((key) => [key, 0]));
let lastSpent = { ...total };
const usageUpdate = (turnId) =>
  send({
    method: 'thread/tokenUsage/updated',
    params: { threadId, turnId, tokenUsage: { last: { ...lastSpent }, total: { ...total }, modelContextWindow: 100000 } },
  });
/** Reports `spent` as the newest response of `turnId`, on top of the thread's total. */
const tokens = (turnId, spent) => {
  lastSpent = Object.fromEntries(COUNTS.map((key) => [key, spent[key] ?? 0]));
  for (const key of COUNTS) total[key] += lastSpent[key];
  if (stateFile) writeFileSync(stateFile, JSON.stringify({ total, lastSpent }));
  usageUpdate(turnId);
};
/** Refuses Codex's own reviewer, as a Codex without it would; true if it did. */
const refusesReviewer = (message, turn) => {
  const flag = process.argv.find((arg) => arg.startsWith('--no-reviewer'));
  if (message.params.approvalsReviewer !== 'auto_review' || !flag || (flag === '--no-reviewer=turn' && !turn)) return false;
  send({ id: message.id, error: { code: -32600, message: 'Invalid request: unknown variant `auto_review`, expected `user` in approvalsReviewer' } });
  return true;
};
const started = (turnId, item) => send({ method: 'item/started', params: { turnId, item } });
const finished = (turnId, item) => send({ method: 'item/completed', params: { turnId, item } });

// With --input-log=<file> the input of every turn/start and turn/steer is appended to <file>.
// With --no-images a turn/start with a localImage is refused.
const inputLog = process.argv.find((arg) => arg.startsWith('--input-log='))?.slice(12);

const stdinLog = process.argv.find((arg) => arg.startsWith('--stdin-log='))?.slice(12);
if (stdinLog) appendFileSync(stdinLog, `${JSON.stringify({ argv: process.argv.slice(2), pid: process.pid })}\n`);
const modelsArg = process.argv.find((arg) => arg.startsWith('--models='))?.slice(9);
const fakeModel = (model, extra = {}) => ({
  id: model,
  model,
  displayName: model.toUpperCase(),
  description: `The ${model} model`,
  hidden: false,
  supportedReasoningEfforts: [{ reasoningEffort: 'low', description: '' }, { reasoningEffort: 'high', description: '' }],
  defaultReasoningEffort: 'low',
  isDefault: false,
  ...extra,
});
const MODELS = [
  fakeModel('fake-5', { isDefault: true }),
  fakeModel('fake-5-mini', { supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: '' }] }),
  fakeModel('fake-secret', { hidden: true }),
];
const modelList = (message) => {
  const cursor = message.params?.cursor;
  switch (modelsArg) {
    case 'mute':
      return;
    case 'unknown':
      return send({ id: message.id, error: { code: -32600, message: 'Invalid request: unknown variant `model/list`' } });
    case 'junk':
      // Lines that are not the answer come first.
      process.stdout.write('null\n[1]\nnot json\n');
      send({ id: message.id + 100, result: { data: [] } });
      return send({ id: message.id, result: { data: 'junk', nextCursor: null } });
    case 'many':
      return send({
        id: message.id,
        result: { data: Array.from({ length: 5000 }, (_, i) => fakeModel(`m-${i}`, { displayName: 'x'.repeat(10000), description: 'y'.repeat(10000) })), nextCursor: null },
      });
    case 'alt':
      return send({ id: message.id, result: { data: [fakeModel('fake-6', { isDefault: true })], nextCursor: null } });
    case 'unknown-code':
      return send({ id: message.id, error: { code: -32601, message: 'unknown method' } });
    case 'dropped':
      return send({
        id: message.id,
        result: { data: [...Array.from({ length: 200 }, (_, i) => fakeModel(`${'x'.repeat(300)}-${i}`)), fakeModel('valid')], nextCursor: null },
      });
    case 'repeats':
      return send({
        id: message.id,
        result: cursor
          ? { data: [fakeModel('beta', { isDefault: true })], nextCursor: null }
          : { data: Array.from({ length: 200 }, () => fakeModel('alpha')), nextCursor: '1' },
      });
    case 'endless':
      return send({ id: message.id, result: { data: [fakeModel(`page-${cursor ?? 0}`)], nextCursor: String(Number(cursor ?? 0) + 1) } });
    case 'pages': {
      const page = Number(cursor ?? 0);
      return send({ id: message.id, result: { data: [MODELS[page]], nextCursor: page < 2 ? String(page + 1) : null } });
    }
    default:
      return send({ id: message.id, result: { data: MODELS, nextCursor: null } });
  }
};

createInterface({ input: process.stdin }).on('line', (line) => {
  if (stdinLog) appendFileSync(stdinLog, `${line}\n`);
  const message = JSON.parse(line);
  if (message.method === 'model/list') return modelList(message);
  if (inputLog && (message.method === 'turn/start' || message.method === 'turn/steer')) {
    appendFileSync(inputLog, `${JSON.stringify({ method: message.method, input: message.params.input })}\n`);
  }
  switch (message.method) {
    case 'initialize':
      if (process.argv.includes('--mute-initialize')) break;
      if (message.params?.capabilities?.experimentalApi && process.argv.includes('--no-experimental')) {
        send({ id: message.id, error: { code: -32600, message: 'Invalid request: experimentalApi capability is not supported' } });
        break;
      }
      experimental = message.params?.capabilities?.experimentalApi === true;
      send({ id: message.id, result: {} });
      break;
    case 'thread/start':
      if (refusesReviewer(message, false)) break;
      if (process.argv.includes('--config-error')) {
        send({ id: message.id, error: { code: -32600, message: `failed to load configuration: ${JSON.stringify(message.params.config)}` } });
        break;
      }
      threadId = message.params.config?.fake_thread ?? threadId;
      threadSettings = { sandbox: message.params.sandbox, approvalPolicy: message.params.approvalPolicy, approvalsReviewer: message.params.approvalsReviewer, config: message.params.config };
      if (process.argv.includes('--mcp-early')) mcpStartup(message.params.config);
      send({ id: message.id, result: { thread: { id: threadId }, model: message.params.model ?? 'fake-model', reasoningEffort: 'medium' } });
      if (!process.argv.includes('--mcp-early')) mcpStartup(message.params.config);
      break;
    case 'thread/compact/start': {
      const turnId = `turn-${++turns}`;
      running = turnId;
      send({ id: message.id, result: {} });
      if (process.argv.includes('--compact-foreign')) {
        send({ method: 'item/commandExecution/requestApproval', id: 900, params: { threadId, turnId: 'turn-foreign', itemId: 'cmd-f', command: 'rm x', cwd: '.', reason: null } });
        setTimeout(() => send({ method: 'turn/started', params: { threadId, turn: { id: turnId } } }), 50);
        onAnswer = (decision) => {
          send({ method: 'warning', params: { threadId, turnId, message: `foreign: ${decision}` } });
          finished(turnId, { type: 'contextCompaction', id: 'compact-1' });
          complete(turnId);
        };
        break;
      }
      send({ method: 'turn/started', params: { threadId, turn: { id: turnId } } });
      if (process.argv.includes('--slow-compact')) break;
      // The item and the deprecated notification both say it.
      finished(turnId, { type: 'contextCompaction', id: 'compact-1' });
      // As Codex 0.175.0 does: the new size of the context, and no tokens spent.
      tokens(turnId, { totalTokens: 900 });
      send({ method: 'thread/compacted', params: { threadId, turnId } });
      complete(turnId);
      break;
    }
    case 'thread/resume':
      if (refusesReviewer(message, false)) break;
      if (message.params.threadId === 'missing') {
        send({ id: message.id, error: { code: -32600, message: 'no rollout found for thread id missing' } });
        break;
      }
      threadId = message.params.threadId;
      threadSettings = { sandbox: message.params.sandbox, approvalPolicy: message.params.approvalPolicy, approvalsReviewer: message.params.approvalsReviewer, config: message.params.config };
      const restored = stateFile && existsSync(stateFile);
      if (restored) ({ total, lastSpent } = JSON.parse(readFileSync(stateFile, 'utf8')));
      send({ id: message.id, result: { thread: { id: message.params.threadId }, model: message.params.model ?? 'fake-model', reasoningEffort: 'medium' } });
      if (restored && !process.argv.includes('--no-replay')) usageUpdate('restored-turn');
      mcpStartup(message.params.config);
      break;
    case 'thread/fork': {
      if (refusesReviewer(message, false)) break;
      if (process.argv.includes('--no-fork')) {
        send({ id: message.id, error: { code: -32600, message: 'Invalid request: unknown variant `thread/fork`, expected one of `initialize`, `thread/start`' } });
        break;
      }
      if (message.params.threadId === 'missing') {
        send({ id: message.id, error: { code: -32600, message: 'no rollout found for thread id missing' } });
        break;
      }
      const from = message.params.threadId;
      threadId = `${from}-fork`;
      threadSettings = { sandbox: message.params.sandbox, approvalPolicy: message.params.approvalPolicy, approvalsReviewer: message.params.approvalsReviewer, config: message.params.config, forkedFrom: from, model: message.params.model };
      if (stateFile && existsSync(stateFile)) ({ total, lastSpent } = JSON.parse(readFileSync(stateFile, 'utf8')));
      else total = { ...total, totalTokens: 500, inputTokens: 450, outputTokens: 50 };
      const notices = [
        { method: 'thread/started', params: { thread: { id: threadId, forkedFromId: from } } },
        ...(process.argv.includes('--fork-silent')
          ? []
          : [{ method: 'thread/tokenUsage/updated', params: { threadId, turnId: 'inherited', tokenUsage: { last: { ...lastSpent }, total: { ...total }, modelContextWindow: 100000 } } }]),
      ];
      const answer = { id: message.id, result: { thread: { id: threadId, forkedFromId: from }, model: message.params.model ?? 'fake-model', reasoningEffort: 'medium' } };
      const burst = process.argv.includes('--fork-late') ? [answer, ...notices] : [...notices, answer];
      process.stdout.write(burst.map((line) => `${JSON.stringify(line)}\n`).join(''));
      break;
    }
    case 'turn/interrupt':
      if (message.params.turnId !== running) {
        send({ id: message.id, error: { code: -32600, message: `turn ${message.params.turnId} is not running` } });
        break;
      }
      send({ id: message.id, result: {} });
      interrupted = message.params.turnId;
      complete(interrupted, 'interrupted');
      break;
    case 'turn/steer': {
      const { expectedTurnId, clientUserMessageId, input } = message.params;
      const refuse = (text) => ({ id: message.id, error: { code: -32600, message: text } });
      if (!active) {
        send(refuse('no active turn to steer'));
        break;
      }
      if (activeAction === 'steer-race') {
        // The turn ended just before the request was read.
        const turnId = active;
        active = undefined;
        process.stdout.write(
          [
            { method: 'item/completed', params: { turnId, item: { type: 'agentMessage', id: `msg-${turnId}`, text: 'first' } } },
            { method: 'turn/completed', params: { turn: { id: turnId, status: 'completed', error: null } } },
            refuse('no active turn to steer'),
          ]
            .map((line) => `${JSON.stringify(line)}\n`)
            .join(''),
        );
        break;
      }
      if (activeAction === 'steer-refuse' || expectedTurnId !== active) {
        send(refuse(`expected active turn id \`${expectedTurnId}\` but found \`${active}\``));
        if (activeAction === 'steer-refuse') {
          say(active, 'refused');
          complete(active);
        }
        break;
      }
      const turnId = active;
      const item = { type: 'userMessage', id: `user-${message.id}`, clientId: clientUserMessageId, content: input };
      if (activeAction === 'steer-die') process.exit(3);
      if (activeAction === 'steer-refuse-note') {
        process.stdout.write(
          [
            { id: message.id, error: { code: -32600, message: 'no active turn to steer' } },
            { method: 'item/completed', params: { turnId: active, item: { type: 'agentMessage', id: 'note-1', text: 'note' } } },
          ]
            .map((line) => `${JSON.stringify(line)}\n`)
            .join(''),
        );
        break;
      }
      if (activeAction === 'steer-ack') {
        active = undefined;
        send({ id: message.id, result: { turnId } });
        say(turnId, 'first');
        complete(turnId);
        break;
      }
      if (activeAction === 'steer-silent') {
        active = undefined;
        started(turnId, item);
        finished(turnId, item);
        say(turnId, 'got it');
        complete(turnId);
        break;
      }
      if (activeAction === 'steer-late') {
        active = undefined;
        process.stdout.write(
          [
            { method: 'item/started', params: { turnId, item } },
            { method: 'item/completed', params: { turnId, item } },
            { method: 'item/completed', params: { turnId, item: { type: 'agentMessage', id: `msg-${turnId}`, text: `got: ${input[0].text.split('\n').at(-1)}` } } },
            { method: 'turn/completed', params: { turn: { id: turnId, status: 'completed', error: null } } },
            { id: message.id, result: { turnId } },
          ]
            .map((line) => `${JSON.stringify(line)}\n`)
            .join(''),
        );
        break;
      }
      if (activeAction === 'steer-burst') {
        active = undefined;
        process.stdout.write(
          [
            { id: message.id, result: { turnId } },
            { method: 'item/started', params: { turnId, item } },
            { method: 'item/completed', params: { turnId, item } },
            { method: 'item/completed', params: { turnId, item: { type: 'agentMessage', id: `msg-${turnId}`, text: `got: ${input[0].text.split('\n').at(-1)}` } } },
            { method: 'turn/completed', params: { turn: { id: turnId, status: 'completed', error: null } } },
          ]
            .map((line) => `${JSON.stringify(line)}\n`)
            .join(''),
        );
        break;
      }
      send({ id: message.id, result: { turnId } });
      const userItem = { type: 'userMessage', id: `user-${message.id}`, clientId: clientUserMessageId, content: input };
      started(turnId, userItem);
      finished(turnId, userItem);
      if (activeAction === 'steer-wait') {
        say(turnId, `got: ${input[0].text.split('\n').at(-1)}`);
        complete(turnId);
      }
      break;
    }
    case 'turn/start': {
      const refuse = (text) => send({ id: message.id, error: { code: -32600, message: text } });
      // --no-images: a version without image inputs (the wording is a guess).
      if (process.argv.includes('--no-images') && message.params.input.some((item) => item.type === 'localImage')) {
        refuse('Invalid request: unknown variant `localImage`, expected one of `text`, `image`');
        break;
      }
      const { collaborationMode, approvalsReviewer } = message.params;
      if (refusesReviewer(message, true)) break;
      if (collaborationMode && (!experimental || process.argv.includes('--no-plan'))) {
        refuse('turn/start.collaborationMode requires experimentalApi capability');
        break;
      }
      if (collaborationMode) threadMode = collaborationMode.mode;
      const turnId = `turn-${++turns}`;
      running = turnId;
      const action = actionOf(message.params.input[0].text);
      active = turnId;
      activeAction = action;
      if (action === 'mute') break;
      if (action === 'req-early') {
        send({ method: 'turn/started', params: { threadId, turn: { id: turnId } } });
        send({ method: 'item/started', params: { threadId, turnId, item: { type: 'commandExecution', id: 'cmd-early', command: 'touch x', cwd: '.' } } });
        send({ method: 'item/commandExecution/requestApproval', id: 400 + turns, params: { threadId, turnId, itemId: 'cmd-early', command: 'touch x', cwd: '.', reason: null } });
        heldStart = message.id;
        break;
      }
      if (action === 'done-then-legacy' || action === 'done-then-elicit') {
        const request =
          action === 'done-then-legacy'
            ? { method: 'execCommandApproval', id: 1000 + turns, params: { conversationId: threadId, callId: 'c', approvalId: null, command: ['touch', 'x'], cwd: '.', reason: null, parsedCmd: [] } }
            : { method: 'mcpServer/elicitation/request', id: 1000 + turns, params: { threadId, turnId: null, serverName: 'docs', environmentId: null, mode: 'form', _meta: null, message: 'Allow?', requestedSchema: { type: 'object', properties: {} } } };
        active = undefined;
        process.stdout.write(
          [
            { id: message.id, result: { turn: { id: turnId } } },
            { method: 'item/completed', params: { turnId, item: { type: 'agentMessage', id: `msg-${turnId}`, text: 'ok' } } },
            { method: 'turn/completed', params: { turn: { id: turnId, status: 'completed', error: null } } },
            request,
          ]
            .map((line) => `${JSON.stringify(line)}\n`)
            .join(''),
        );
        break;
      }
      if (action.startsWith('unanswered-')) {
        const legacy = { method: 'execCommandApproval', id: 1000 + turns, params: { conversationId: threadId, callId: 'c', approvalId: null, command: ['touch', 'x'], cwd: '.', reason: null, parsedCmd: [] } };
        const current = { method: 'item/commandExecution/requestApproval', id: 1000 + turns, params: { threadId, turnId, itemId: 'cmd-x', command: 'touch x', cwd: '.', reason: null } };
        const request = action === 'unanswered-done-then-req' ? current : legacy;
        const done = [
          { method: 'item/completed', params: { turnId, item: { type: 'agentMessage', id: `msg-${turnId}`, text: 'ok' } } },
          { method: 'turn/completed', params: { turn: { id: turnId, status: 'completed', error: null } } },
        ];
        active = undefined;
        const burst = action === 'unanswered-legacy-then-done' ? [request, ...done] : [...done, request];
        process.stdout.write(burst.map((line) => `${JSON.stringify(line)}\n`).join(''));
        setTimeout(() => send({ id: message.id, result: { turn: { id: turnId } } }), 50);
        break;
      }
      if (action === 'stale-then-legacy' || action === 'foreign-then-legacy' || action === 'goal-then-legacy') {
        const [thread, ended] =
          action === 'stale-then-legacy' ? [threadId, `turn-${turns - 1}`] : action === 'foreign-then-legacy' ? ['thread-other', 'turn-other'] : [threadId, 'turn-goal'];
        const end = { method: 'turn/completed', params: { threadId: thread, turn: { id: ended, status: 'completed', error: null } } };
        const request = { method: 'execCommandApproval', id: 800 + turns, params: { conversationId: threadId, callId: 'c', approvalId: null, command: ['touch', 'x'], cwd: '.', reason: null, parsedCmd: [] } };
        process.stdout.write([end, request].map((line) => `${JSON.stringify(line)}\n`).join(''));
        heldStart = message.id;
        break;
      }
      if (action === 'legacy-early' || action === 'elicit-early') {
        send(
          action === 'legacy-early'
            ? { method: 'execCommandApproval', id: 800 + turns, params: { conversationId: threadId, callId: 'c', approvalId: null, command: ['touch', 'x'], cwd: '.', reason: null, parsedCmd: [] } }
            : { method: 'mcpServer/elicitation/request', id: 800 + turns, params: { threadId, turnId: null, serverName: 'docs', environmentId: null, mode: 'form', _meta: null, message: 'Allow?', requestedSchema: { type: 'object', properties: {} } } },
        );
        heldStart = message.id;
        break;
      }
      if (action === 'req-foreign') {
        send({ method: 'item/commandExecution/requestApproval', id: 500 + turns, params: { threadId, turnId: 'turn-foreign', itemId: 'cmd-f', command: 'rm x', cwd: '.', reason: null } });
        setTimeout(() => send({ id: message.id, result: { turn: { id: turnId } } }), 100);
        onAnswer = (decision) => {
          say(turnId, `foreign: ${decision}`);
          complete(turnId);
        };
        break;
      }
      if (action.startsWith('patch-early-') || action === 'patch-unknown') {
        const itemId = `patch-${turnId}`;
        const file = action.slice(12);
        if (action === 'patch-unknown') send({ id: message.id, result: { turn: { id: turnId } } });
        else {
          started(turnId, { type: 'fileChange', id: itemId, status: 'inProgress', changes: [{ path: file, kind: { type: 'add' }, diff: '+hi' }] });
        }
        send({
          method: 'item/fileChange/requestApproval',
          id: 200 + turns,
          params: { threadId, turnId, itemId, startedAtMs: Date.now(), reason: null, grantRoot: null },
        });
        if (action !== 'patch-unknown') send({ id: message.id, result: { turn: { id: turnId } } });
        break;
      }
      if (threadMode === 'plan' && action !== 'policy' && action !== 'thread') {
        send({ id: message.id, result: { turn: { id: turnId } } });
        const itemId = `plan-${turnId}`;
        started(turnId, { type: 'plan', id: itemId, text: '' });
        send({ method: 'item/plan/delta', params: { threadId, turnId, itemId, delta: '# Plan\n' } });
        if (action === 'hang') break;
        send({ method: 'item/plan/delta', params: { threadId, turnId, itemId, delta: `1. ${action}` } });
        finished(turnId, { type: 'plan', id: itemId, text: `# Plan\n1. ${action}` });
        complete(turnId);
        break;
      }
      if (action === 'burst') {
        process.stdout.write(
          [
            { id: message.id, result: { turn: { id: turnId } } },
            { method: 'item/completed', params: { turnId, item: { type: 'agentMessage', id: `msg-${turnId}`, text: 'burst' } } },
            { method: 'turn/completed', params: { turn: { id: turnId, status: 'completed', error: null } } },
          ]
            .map((line) => `${JSON.stringify(line)}\n`)
            .join(''),
        );
        break;
      }
      if (action === 'goal-before' || action === 'goal-after') {
        const goal = 'turn-goal';
        tokens(goal, { totalTokens: 44, inputTokens: 40, outputTokens: 4 });
        const answer = { id: message.id, result: { turn: { id: turnId } } };
        const leftovers = [
          { method: 'item/agentMessage/delta', params: { threadId, turnId: goal, itemId: 'msg-goal', delta: 'goal ' } },
          { method: 'item/completed', params: { turnId: goal, item: { type: 'agentMessage', id: 'msg-goal', text: 'goal done' } } },
          { method: 'turn/completed', params: { turn: { id: goal, status: 'completed', error: null } } },
        ];
        const burst = action === 'goal-before' ? [...leftovers, answer] : [answer, ...leftovers];
        process.stdout.write(burst.map((line) => `${JSON.stringify(line)}\n`).join(''));
        tokens(turnId, { totalTokens: 22, inputTokens: 20, outputTokens: 2 });
        say(turnId, 'ok');
        complete(turnId);
        break;
      }
      if (action === 'early-count') {
        send({ method: 'turn/started', params: { threadId, turn: { id: turnId } } });
        tokens(turnId, { totalTokens: 110, inputTokens: 100, outputTokens: 10 });
        send({ id: message.id, result: { turn: { id: turnId } } });
        tokens(turnId, { totalTokens: 22, inputTokens: 20, outputTokens: 2 });
        say(turnId, 'ok');
        complete(turnId);
        break;
      }
      if (action === 'late-start') {
        send({ method: 'turn/started', params: { threadId, turn: { id: `turn-${turns - 1}` } } });
        setTimeout(() => send({ id: message.id, result: { turn: { id: turnId } } }), 300);
        break;
      }
      send({ id: message.id, result: { turn: { id: turnId } } });
      if (interrupted) {
        say(interrupted, 'late');
        complete(interrupted, 'interrupted');
        interrupted = undefined;
      }
      if (isRelayAction(action)) {
        void relayAction(threadSettings.config['mcp_servers.relay.url'], action).then((text) => {
          say(turnId, text);
          complete(turnId);
        });
        break;
      }
      if (action.startsWith('steer-')) finished(turnId, { type: 'agentMessage', id: `wait-${turnId}`, text: 'waiting' });
      if (action === 'rich') {
        started(turnId, { type: 'reasoning', id: 'rs-1', summary: [], content: [] });
        const delta = (method, extra, text) => send({ method, params: { threadId, turnId, itemId: 'rs-1', delta: text, ...extra } });
        delta('item/reasoning/summaryTextDelta', { summaryIndex: 0 }, 'Plan ');
        delta('item/reasoning/summaryTextDelta', { summaryIndex: 0 }, 'it.');
        delta('item/reasoning/summaryTextDelta', { summaryIndex: 1 }, 'Act.');
        // The raw text, when both come, is not what the item ends with.
        delta('item/reasoning/textDelta', { contentIndex: 0 }, 'raw');
        finished(turnId, { type: 'reasoning', id: 'rs-1', summary: ['Plan it.', 'Act.'], content: ['raw'] });
        tokens(turnId, { totalTokens: 130, inputTokens: 100, cachedInputTokens: 60, outputTokens: 30, reasoningOutputTokens: 10 });

        const command = { type: 'commandExecution', id: 'cmd-1', command: 'false', cwd: '/w', status: 'inProgress', aggregatedOutput: null, exitCode: null };
        started(turnId, command);
        finished(turnId, { ...command, status: 'failed', aggregatedOutput: 'nope', exitCode: 2 });
        const patch = {
          type: 'fileChange',
          id: 'patch-1',
          status: 'inProgress',
          changes: [
            { path: 'a.txt', kind: { type: 'add' }, diff: '+hi' },
            { path: 'b.txt', kind: { type: 'update', move_path: null }, diff: '-x\n+y' },
            { path: 'c.txt', kind: { type: 'delete' }, diff: '' },
          ],
        };
        started(turnId, patch);
        finished(turnId, { ...patch, status: 'completed' });
        started(turnId, { type: 'webSearch', id: 'ws-1', query: '', action: null });
        finished(turnId, { type: 'webSearch', id: 'ws-1', query: 'node sqlite', action: { type: 'search', query: 'node sqlite' } });
        const mcp = { type: 'mcpToolCall', id: 'mcp-1', server: 'relay', tool: 'ask', arguments: { agent: 'b' }, status: 'inProgress', result: null, error: null };
        started(turnId, mcp);
        finished(turnId, { ...mcp, status: 'completed', result: { content: [{ type: 'text', text: 'pong' }] } });
        send({
          method: 'turn/plan/updated',
          params: { threadId, turnId, explanation: null, plan: [{ step: 'one', status: 'completed' }, { step: 'two', status: 'inProgress' }, { step: 'three', status: 'pending' }] },
        });
        send({ method: 'model/rerouted', params: { threadId, turnId, fromModel: 'big', toModel: 'small', reason: 'highRiskCyberActivity' } });

        send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: `msg-${turnId}`, delta: 'Hel' } });
        send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: `msg-${turnId}`, delta: 'lo' } });
        say(turnId, 'Hello');
        tokens(turnId, { totalTokens: 55, inputTokens: 50, cachedInputTokens: 40, cacheWriteInputTokens: 5, outputTokens: 5 });
        complete(turnId);
      } else if (action === 'spend') {
        tokens(turnId, { totalTokens: 110, inputTokens: 100, outputTokens: 10 });
        say(turnId, 'ok');
        complete(turnId);
      } else if (action === 'interleave') {
        tokens(turnId, { totalTokens: 33, inputTokens: 30, outputTokens: 3 });
        tokens(`turn-${turns - 1}`, { totalTokens: 11, inputTokens: 10, outputTokens: 1 });
        tokens(turnId, { totalTokens: 22, inputTokens: 20, outputTokens: 2 });
        say(turnId, 'ok');
        complete(turnId);
      } else if (action === 'old-repeat') {
        const old = { ...total, totalTokens: total.totalTokens - 22, inputTokens: total.inputTokens - 20, outputTokens: total.outputTokens - 2 };
        send({ method: 'thread/tokenUsage/updated', params: { threadId, turnId: `turn-${turns - 1}`, tokenUsage: { last: { ...lastSpent }, total: old } } });
        tokens(turnId, { totalTokens: 22, inputTokens: 20, outputTokens: 2 });
        say(turnId, 'ok');
        complete(turnId);
      } else if (action === 'other-threads') {
        for (let i = 0; i < 70; i++) {
          const counts = { totalTokens: i, inputTokens: i, outputTokens: 0 };
          send({ method: 'thread/tokenUsage/updated', params: { threadId: `other-${i}`, turnId: 'x', tokenUsage: { last: counts, total: counts } } });
        }
        tokens(turnId, { totalTokens: 110, inputTokens: 100, outputTokens: 10 });
        say(turnId, 'ok');
        complete(turnId);
      } else if (action === 'spend-20') {
        tokens(turnId, { totalTokens: 22, inputTokens: 20, outputTokens: 2 });
        say(turnId, 'ok');
        complete(turnId);
      } else if (action === 'resend') {
        usageUpdate(turnId);
        tokens(turnId, { totalTokens: 22, inputTokens: 20, outputTokens: 2 });
        say(turnId, 'ok');
        complete(turnId);
      } else if (action === 'spend-hang') {
        tokens(turnId, { totalTokens: 8, inputTokens: 7, outputTokens: 1 });
      } else if (action === 'late-usage') {
        tokens(`turn-${turns - 1}`, { totalTokens: 1000, inputTokens: 900, outputTokens: 100 });
        say(turnId, 'ok');
        complete(turnId);
      } else if (action === 'usage') {
        tokens(turnId, { totalTokens: 1234, inputTokens: 1200, outputTokens: 34 });
        send({
          method: 'account/rateLimits/updated',
          params: {
            rateLimits: {
              primary: { usedPercent: 12.4, windowDurationMins: 300, resetsAt: 2000000000 },
              secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: null },
            },
          },
        });
        say(turnId, 'ok');
        complete(turnId);
      } else if (action === 'retry') {
        send({ method: 'error', params: { error: { message: 'Reconnecting... 1/5', codexErrorInfo: 'serverOverloaded', additionalDetails: 'Selected model is at capacity.' }, willRetry: true, threadId, turnId } });
        say(turnId, 'ok');
        complete(turnId);
      } else if (action === 'prompt') {
        // The whole text of the turn, as the engine framed it.
        say(turnId, message.params.input[0].text);
        complete(turnId);
      } else if (action === 'pid') {
        say(turnId, String(process.pid));
        complete(turnId);
      } else if (action === 'die') {
        process.exit(3);
      } else if (action.startsWith('fail-')) {
        send({
          method: 'account/rateLimits/updated',
          params: { rateLimits: { primary: { usedPercent: 100, resetsAt: 2000000000 }, secondary: { usedPercent: 40, resetsAt: 2100000000 } } },
        });
        const error = { message: 'it failed', codexErrorInfo: action.slice(5), additionalDetails: null };
        send({ method: 'error', params: { error: { message: 'retrying' }, willRetry: true, threadId, turnId } });
        send({ method: 'turn/completed', params: { turn: { id: turnId, status: 'failed', error } } });
      } else if (action === 'policy') {
        const { approvalPolicy, sandboxPolicy, effort } = message.params;
        say(turnId, JSON.stringify({ approvalPolicy, sandboxPolicy, effort, approvalsReviewer, collaborationMode }));
        complete(turnId);
      } else if (action === 'thread') {
        say(turnId, JSON.stringify({ ...threadSettings, experimental, threadMode }));
        complete(turnId);
      } else if (action === 'legacy-exec') {
        send({
          method: 'execCommandApproval',
          id: 101,
          params: {
            conversationId: threadId,
            callId: 'call-1',
            approvalId: null,
            command: ['touch', 'x'],
            cwd: '.',
            reason: null,
            parsedCmd: [],
          },
        });
      } else if (action === 'legacy-patch') {
        send({
          method: 'applyPatchApproval',
          id: 102,
          params: {
            conversationId: threadId,
            callId: 'call-2',
            fileChanges: { 'a.txt': { type: 'add', content: 'hello' } },
            reason: null,
            grantRoot: null,
          },
        });
      } else if (action === 'question') {
        send({
          method: 'item/tool/requestUserInput',
          id: 103,
          params: {
            threadId,
            turnId,
            itemId: 'q-1',
            isBlocking: true,
            autoResolutionMs: null,
            questions: [
              { id: 'color', header: 'Color', question: 'Which color?', isOther: true, isSecret: false, options: [{ label: 'Red', description: '' }, { label: 'Blue', description: '' }] },
            ],
          },
        });
      } else if (action === 'req-thread' || action === 'req-old') {
        send({
          method: 'item/commandExecution/requestApproval',
          id: 600 + turns,
          params: {
            threadId: action === 'req-thread' ? 'thread-other' : threadId,
            turnId: action === 'req-old' ? `turn-${turns - 1}` : turnId,
            itemId: 'cmd-x',
            command: 'touch x',
            cwd: '.',
            reason: null,
          },
        });
      } else if (action === 'req-legacy-thread') {
        send({
          method: 'execCommandApproval',
          id: 700 + turns,
          params: { conversationId: 'thread-other', callId: 'c', approvalId: null, command: ['touch', 'x'], cwd: '.', reason: null, parsedCmd: [] },
        });
      } else if (action.startsWith('net-')) {
        send({
          method: 'item/commandExecution/requestApproval',
          id: 104,
          params: {
            kind: 'command',
            threadId,
            turnId,
            itemId: `net-${turns}`,
            startedAtMs: Date.now(),
            approvalId: `approval-${turns}`,
            environmentId: null,
            reason: 'needs network access',
            networkApprovalContext: { host: action.slice(4), protocol: 'https' },
          },
        });
      } else if (action === 'go') {
        const item = { type: 'commandExecution', id: 'cmd-1', command: 'touch x', cwd: '.' };
        send({ method: 'item/started', params: { turnId, item } });
        send({
          method: 'item/commandExecution/requestApproval',
          id: 100,
          params: { threadId, turnId, itemId: 'cmd-1', command: 'touch x', cwd: '.', reason: null },
        });
      }
      break;
    }
    case undefined: {
      const answerLog = process.argv.find((arg) => arg.startsWith('--answer-log='))?.slice(13);
      // Every answer to a request of ours is logged; those of the requests numbered from 1000 end there.
      if (answerLog) appendFileSync(answerLog, `${JSON.stringify(message.result ?? message.error)}\n`);
      if (answerLog && message.id >= 1000) break;
      // The answer to our approval request.
      const turnId = `turn-${turns}`;
      if (message.result?.answers) {
        say(turnId, JSON.stringify(message.result.answers));
        complete(turnId);
        break;
      }
      const decision = message.error ? 'unsupported' : (message.result?.decision ?? message.result?.action);
      if (onAnswer) {
        const then = onAnswer;
        onAnswer = undefined;
        then(typeof decision === 'string' ? decision : JSON.stringify(decision));
        break;
      }
      if (heldStart !== undefined) {
        send({ id: heldStart, result: { turn: { id: turnId } } });
        heldStart = undefined;
      }
      if (decision === 'cancel') break; // The client interrupts the turn.
      say(turnId, decision === 'accept' || decision === 'approved' ? 'ran' : decision?.denied ? 'denied' : String(decision));
      complete(turnId);
      break;
    }
  }
});
