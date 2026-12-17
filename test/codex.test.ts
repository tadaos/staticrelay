import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { CodexAdapter } from '../src/adapters/codex.ts';
import { Engine } from '../src/engine.ts';
import { USER, type ApprovalDecision, type EngineEvent } from '../src/types.ts';
import { approvalAsked, approvalsAsked } from './helpers.ts';

const fake = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url));
const adapter = () => new CodexAdapter(process.execPath, [fake], false);

async function run(approvals: boolean, allow: boolean, prompt = 'go') {
  const decision: ApprovalDecision = allow ? { type: 'accept' } : { type: 'decline', message: 'not that' };
  const engine = new Engine({ approvals });
  engine.addAgent({ name: 'c', adapter: adapter() });
  const events: EngineEvent[] = [];
  engine.on((event) => {
    events.push(event);
    const asked = approvalAsked(event);
    if (asked) engine.resolveApproval(asked.id, decision);
  });
  const answer = await engine.ask(USER, 'c', prompt);
  await engine.stop();
  return { answer, events, sessions: engine.sessions() };
}

test('an approval request from Codex reaches the host and its answer goes back', async () => {
  const allowed = await run(true, true);
  expect(allowed.answer).toBe('ran');
  expect(allowed.sessions).toEqual({ c: 'thread-1' });
  expect(approvalsAsked(allowed.events)[0]).toMatchObject({
    agent: 'c',
    tool: 'shell',
    input: { command: 'touch x' },
  });

  expect((await run(true, false)).answer).toBe('decline');
});

test('without a host to approve, Codex requests are declined', async () => {
  const { answer, events } = await run(false, true);
  expect(answer).toBe('decline');
  expect(approvalsAsked(events)).toEqual([]);
});

test('a server that exits mid-turn fails the turn instead of hanging', async () => {
  const engine = new Engine();
  engine.addAgent({
    name: 'c',
    adapter: new CodexAdapter(process.execPath, ['-e', 'process.exit(3)'], false),
  });
  await expect(engine.ask(USER, 'c', 'go')).rejects.toThrow(/exited with code 3/);
  await engine.stop();
});

test('approval requests in the old form reach the host too', async () => {
  const exec = await run(true, true, 'legacy-exec');
  expect(exec.answer).toBe('ran');
  expect(approvalsAsked(exec.events)[0]).toMatchObject({
    tool: 'shell',
    // All of what it asks, but for the ids of the occurrence.
    input: { command: ['touch', 'x'], cwd: '.', reason: null, parsedCmd: [] },
  });
  expect((await run(true, false, 'legacy-exec')).answer).toBe('denied');

  const patch = await run(true, true, 'legacy-patch');
  expect(patch.answer).toBe('ran');
  expect(approvalsAsked(patch.events)[0]).toMatchObject({
    tool: 'apply_patch',
    input: { fileChanges: { 'a.txt': { type: 'add', content: 'hello' } }, reason: null, grantRoot: null },
  });
  expect((await run(false, true, 'legacy-patch')).answer).toBe('denied');
  // Four processes of the fake Codex in a row: seconds under the load of the whole run.
}, 30_000);

test('every turn restates the approval and sandbox policies', async () => {
  const policies = async (approvals: boolean, options: Record<string, unknown>) => {
    const engine = new Engine({ approvals });
    engine.addAgent({ name: 'c', adapter: adapter(), options });
    const answers = [await engine.ask(USER, 'c', 'policy'), await engine.ask(USER, 'c', 'policy')];
    await engine.stop();
    return answers.map((answer) => JSON.parse(answer));
  };
  const readOnly = { approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly' } };
  expect(await policies(false, {})).toEqual([readOnly, readOnly]);
  const write = { approvalPolicy: 'untrusted', sandboxPolicy: { type: 'workspaceWrite' } };
  expect(await policies(true, { sandbox: 'workspace-write', approvalPolicy: 'untrusted' })).toEqual([write, write]);
});

test('a server that never answers initialize fails the turn', async () => {
  const engine = new Engine();
  engine.addAgent({
    name: 'c',
    adapter: new CodexAdapter(process.execPath, [fake, '--mute-initialize'], false),
    options: { requestTimeoutMs: { initialize: 200 } },
  });
  await expect(engine.ask(USER, 'c', 'pid')).rejects.toThrow(/did not answer initialize/);
  await engine.stop();
});

test('a server that never answers turn/start fails the turn and is replaced', async () => {
  const engine = new Engine();
  // Only what has to time out is short; the rest keeps its room, also on a busy machine.
  engine.addAgent({ name: 'c', adapter: adapter(), options: { requestTimeoutMs: { 'turn/start': 300 } } });
  const pid = await engine.ask(USER, 'c', 'pid');
  await expect(engine.ask(USER, 'c', 'mute')).rejects.toThrow(/did not answer turn\/start/);
  expect(await engine.ask(USER, 'c', 'pid')).not.toBe(pid);
  expect(engine.sessions()).toEqual({ c: 'thread-1' });
  await engine.stop();
});

test('an interrupt stops a compaction through the protocol, without killing the server', async () => {
  // A grace period longer than the test: only `turn/interrupt` can end the turn in time.
  const engine = new Engine({ interruptGraceMs: 60_000 });
  engine.addAgent({ name: 'c', adapter: new CodexAdapter(process.execPath, [fake, '--slow-compact'], false) });
  const pid = await engine.ask(USER, 'c', 'pid');
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));
  const compacting = engine.ask(USER, 'c', '/compact');
  const stopped = expect(compacting).rejects.toThrow();
  while (engine.interrupt('c') === 0) await new Promise((res) => setTimeout(res, 5));
  await stopped;
  expect(events.filter((event) => event.type === 'turn').at(-1)?.record).toMatchObject({ status: 'interrupted' });
  expect(await engine.ask(USER, 'c', 'pid')).toBe(pid);
  await engine.stop();
}, 15_000);

test("a late turn/started of an earlier turn does not become the id the interrupt goes to", async () => {
  // A grace period longer than the test: only a `turn/interrupt` with the right id ends the turn in time.
  const engine = new Engine({ interruptGraceMs: 60_000 });
  engine.addAgent({ name: 'c', adapter: adapter() });
  expect(await engine.ask(USER, 'c', 'burst')).toBe('burst');
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));
  const stopped = expect(engine.ask(USER, 'c', 'late-start')).rejects.toThrow();
  while (engine.interrupt('c') === 0) await new Promise((res) => setTimeout(res, 5));
  await stopped;
  expect(events.filter((event) => event.type === 'turn').at(-1)?.record).toMatchObject({ status: 'interrupted' });
  await engine.stop();
}, 15_000);

test('what identifies a request is all of it: two network destinations are two requests', async () => {
  const engine = new Engine({ approvals: true });
  engine.addAgent({ name: 'c', adapter: adapter() });
  const asked: unknown[] = [];
  engine.on((event) => {
    const request = approvalAsked(event);
    if (!request) return;
    asked.push(request.input);
    engine.resolveApproval(request.id, { type: 'acceptForSession' });
  });
  expect(await engine.ask(USER, 'c', 'net-a.example')).toBe('acceptForSession');
  expect(await engine.ask(USER, 'c', 'net-b.example')).toBe('acceptForSession');
  // The same destination again, in another turn (other ids): not asked.
  expect(await engine.ask(USER, 'c', 'net-a.example')).toBe('ran');
  expect(asked).toEqual([
    { kind: 'command', environmentId: null, reason: 'needs network access', networkApprovalContext: { host: 'a.example', protocol: 'https' } },
    { kind: 'command', environmentId: null, reason: 'needs network access', networkApprovalContext: { host: 'b.example', protocol: 'https' } },
  ]);
  await engine.stop();
});

test('a change asked before the answer to turn/start shows its changes, and one it cannot see is never like another', async () => {
  const engine = new Engine({ approvals: true });
  engine.addAgent({ name: 'c', adapter: adapter() });
  const asked: unknown[] = [];
  engine.on((event) => {
    const request = approvalAsked(event);
    if (!request) return;
    asked.push(request.input);
    engine.resolveApproval(request.id, { type: 'acceptForSession' });
  });
  // Asked before turn/start is answered: shown with its changes, but counted once ("ran": Codex got accept).
  expect(await engine.ask(USER, 'c', 'patch-early-a.txt')).toBe('ran');
  expect(await engine.ask(USER, 'c', 'patch-early-b.txt')).toBe('ran');
  expect(asked.map((input) => (input as { changes: Array<{ path: string }> }).changes.map((change) => change.path))).toEqual([
    ['a.txt'],
    ['b.txt'],
  ]);
  // The item it is about was never seen: what it changes is unknown, so it is asked each time.
  expect(await engine.ask(USER, 'c', 'patch-unknown')).toBe('acceptForSession');
  expect(await engine.ask(USER, 'c', 'patch-unknown')).toBe('acceptForSession');
  expect(asked).toHaveLength(4);
  await engine.stop();
});

test('a request of another conversation or another turn never reaches the host', async () => {
  const engine = new Engine({ approvals: true });
  engine.addAgent({ name: 'c', adapter: adapter() });
  const events: EngineEvent[] = [];
  engine.on((event) => {
    events.push(event);
    const request = approvalAsked(event);
    if (request) engine.resolveApproval(request.id, { type: 'acceptForSession' });
  });
  expect(await engine.ask(USER, 'c', 'req-thread')).toBe('decline');
  await engine.ask(USER, 'c', 'pid');
  expect(await engine.ask(USER, 'c', 'req-old')).toBe('decline');
  expect(await engine.ask(USER, 'c', 'req-legacy-thread')).toBe('denied');
  expect(approvalsAsked(events)).toEqual([]);
  await engine.stop();
});

test('a request that comes before the answer to turn/start reaches the host at once, and counts once', async () => {
  const engine = new Engine({ approvals: true, turnTimeoutMs: 10_000 });
  engine.addAgent({ name: 'c', adapter: adapter() });
  const events: EngineEvent[] = [];
  engine.on((event) => {
    events.push(event);
    const request = approvalAsked(event);
    if (request && (request.input as { command?: string }).command === 'touch x') {
      engine.resolveApproval(request.id, { type: 'acceptForSession' });
    }
  });
  // Codex waits for the answer before it answers turn/start: holding the request back would never end.
  // The host said acceptForSession; Codex was told accept ("ran").
  expect(await engine.ask(USER, 'c', 'req-early')).toBe('ran');
  const [early] = approvalsAsked(events);
  // Not known yet to be this turn's: never like another request, and remembered for this once only.
  expect(early!.input).toMatchObject({ command: 'touch x', turnUnconfirmed: expect.any(String) });
  expect(engine.snapshot().requests[0]).toMatchObject({ status: 'resolved', decision: { type: 'accept' } });

  // One for another turn, which turn/start then shows is not ours: refused, and it expires.
  expect(await engine.ask(USER, 'c', 'req-foreign')).toBe('foreign: decline');
  expect(engine.snapshot().requests[1]).toMatchObject({ status: 'expired' });
  await engine.stop();
});

test('every request before the turn is confirmed counts once, with or without a turnId', async () => {
  const engine = new Engine({ approvals: true, turnTimeoutMs: 10_000 });
  engine.addAgent({ name: 'c', adapter: adapter() });
  const events: EngineEvent[] = [];
  engine.on((event) => {
    events.push(event);
    const request = approvalAsked(event);
    if (request) engine.resolveApproval(request.id, { type: 'acceptForSession' });
  });
  for (const action of ['legacy-early', 'legacy-early', 'elicit-early', 'elicit-early']) {
    // Codex is told accept ("ran"), never accept for the session.
    expect(await engine.ask(USER, 'c', action)).toBe('ran');
  }
  const asked = approvalsAsked(events);
  expect(asked).toHaveLength(4);
  for (const request of asked) expect(request.input).toMatchObject({ turnUnconfirmed: expect.any(String) });
  expect(engine.snapshot().requests.map((request) => request.kind === 'approval' && request.decision?.type)).toEqual([
    'accept',
    'accept',
    'accept',
    'accept',
  ]);
  await engine.stop();
});

test('a compaction withdraws a request of another turn once turn/started says which turn it is', async () => {
  const engine = new Engine({ approvals: true, turnTimeoutMs: 10_000 });
  engine.addAgent({ name: 'c', adapter: new CodexAdapter(process.execPath, [fake, '--compact-foreign'], false) });
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));
  await engine.ask(USER, 'c', 'pid');
  expect(await engine.ask(USER, 'c', '/compact')).toBe('Context compacted.');
  expect(approvalsAsked(events)).toHaveLength(1);
  expect(engine.snapshot().requests[0]).toMatchObject({ status: 'expired' });
  // Codex heard the refusal.
  expect(events.some((event) => event.type === 'item' && event.record.event.type === 'notice' && event.record.event.text === 'foreign: decline')).toBe(true);
  await engine.stop();
});
