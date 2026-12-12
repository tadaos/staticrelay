// Minimal stand-in for `codex app-server`. The last line of the prompt picks
// what the turn does:
//   go    asks to run a command and reports what was decided ("cancel" leaves the turn hanging)
//   question  asks the user a question and answers with what came back
//   pid   answers with this process id
//   hang  never ends by itself; `turn/interrupt` ends it as interrupted
//   die   exits in the middle of the turn
//   fail-<codexErrorInfo>  fails the turn with that error (after reporting a used-up quota)
// Resuming the thread "missing" is refused.
//   mute  never answers `turn/start`
//   policy       answers with the policies and effort sent in `turn/start`
//   usage        reports token usage and quotas, then answers "ok"
// `thread/compact/start` runs a turn that says nothing.
//   burst        answers and ends the turn in one write, before the client knows its id
//   late-start   first sends a late `turn/started` of the previous turn, answers
//                `turn/start` 300 ms later and then never ends by itself
//   legacy-exec  asks to run a command in the old request form
//   legacy-patch asks to apply a patch in the old request form
// Started with `--mute-initialize` it never answers `initialize`; with
// `--slow-compact` a compaction only ends when interrupted.
// A turn that follows an interrupted one first replays a late event of the old
// turn, which the client must ignore. `turn/interrupt` for a turn other than the
// running one is refused and changes nothing.
import { createInterface } from 'node:readline';

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const threadId = 'thread-1';
let turns = 0;
let interrupted;
let running;

const say = (turnId, text) =>
  send({ method: 'item/completed', params: { turnId, item: { type: 'agentMessage', id: `msg-${turnId}`, text } } });
const complete = (turnId, status = 'completed') =>
  send({ method: 'turn/completed', params: { turn: { id: turnId, status, error: null } } });

createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  switch (message.method) {
    case 'initialize':
      if (process.argv.includes('--mute-initialize')) break;
      send({ id: message.id, result: {} });
      break;
    case 'thread/start':
      send({ id: message.id, result: { thread: { id: threadId }, model: message.params.model ?? 'fake-model', reasoningEffort: 'medium' } });
      break;
    case 'thread/compact/start': {
      const turnId = `turn-${++turns}`;
      running = turnId;
      send({ id: message.id, result: {} });
      send({ method: 'turn/started', params: { threadId, turn: { id: turnId } } });
      if (!process.argv.includes('--slow-compact')) complete(turnId);
      break;
    }
    case 'thread/resume':
      if (message.params.threadId === 'missing') {
        send({ id: message.id, error: { code: -32600, message: 'no rollout found for thread id missing' } });
        break;
      }
      send({ id: message.id, result: { thread: { id: message.params.threadId } } });
      break;
    case 'turn/interrupt':
      if (message.params.turnId !== running) {
        send({ id: message.id, error: { code: -32600, message: `turn ${message.params.turnId} is not running` } });
        break;
      }
      send({ id: message.id, result: {} });
      interrupted = message.params.turnId;
      complete(interrupted, 'interrupted');
      break;
    case 'turn/start': {
      const turnId = `turn-${++turns}`;
      running = turnId;
      const action = message.params.input[0].text.split('\n').at(-1);
      if (action === 'mute') break;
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
      if (action === 'usage') {
        send({
          method: 'thread/tokenUsage/updated',
          params: { threadId, turnId, tokenUsage: { last: { totalTokens: 1234 }, total: { totalTokens: 9999 }, modelContextWindow: 100000 } },
        });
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
        say(turnId, JSON.stringify({ approvalPolicy, sandboxPolicy, effort }));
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
      } else if (action === 'go') {
        const item = { type: 'commandExecution', id: 'cmd-1', command: 'touch x', cwd: '.' };
        send({ method: 'item/started', params: { turnId, item } });
        send({
          method: 'item/commandExecution/requestApproval',
          id: 100,
          params: { itemId: 'cmd-1', command: 'touch x', cwd: '.', reason: null },
        });
      }
      break;
    }
    case undefined: {
      // The answer to our approval request.
      const turnId = `turn-${turns}`;
      if (message.result?.answers) {
        say(turnId, JSON.stringify(message.result.answers));
        complete(turnId);
        break;
      }
      const decision = message.error ? 'unsupported' : message.result?.decision;
      if (decision === 'cancel') break; // The client interrupts the turn.
      say(turnId, decision === 'accept' || decision === 'approved' ? 'ran' : decision?.denied ? 'denied' : String(decision));
      complete(turnId);
      break;
    }
  }
});
