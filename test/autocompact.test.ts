import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ClaudeAdapter } from '../src/adapters/claude.ts';
import { Engine, type EngineOptions } from '../src/engine.ts';
import { ENGINE, USER, type AgentAdapter, type AgentCommand, type EngineEvent, type MessageRecord } from '../src/types.ts';
import { items, turnsEnded } from './helpers.ts';

const closers: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'strelay-compact-'));
  closers.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

/**
 * An agent that reports its context after each turn: the last line of the
 * prompt is the tokens in use, of a window of 1000. `/compact` runs as its
 * command and leaves `after` tokens.
 */
function compacting(options: { after?: number; commands?: AgentCommand[]; declares?: boolean } = {}) {
  const ran: string[] = [];
  const adapter: AgentAdapter = {
    kind: 'fake',
    capabilities: { commands: options.declares ?? true },
    open(input) {
      input.onCommands?.(options.commands ?? [{ name: 'compact' }, { name: 'clear' }]);
      return {
        alive: true,
        async runTurn(prompt) {
          ran.push(prompt.split('\n').at(-1)!);
          input.onStatus?.({ context: { usedTokens: Number(prompt.split('\n').at(-1)) || 0, maxTokens: 1000 } });
          return { text: 'ok', isError: false };
        },
        runCommand(text) {
          ran.push(text);
          input.onStatus?.({ context: { usedTokens: options.after ?? 100, maxTokens: 1000 } });
          return Promise.resolve({ text: 'compacted', isError: false });
        },
        interrupt() {},
        close() {},
      };
    },
  };
  return { adapter, ran };
}

async function setup(autoCompact: number | undefined, adapterOptions = {}, options: EngineOptions = {}) {
  const engine = new Engine({ workDir: scratch(), ...options });
  closers.push(() => engine.stop());
  const { adapter, ran } = compacting(adapterOptions);
  engine.addAgent({ name: 'a', adapter, autoCompact });
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));
  /** Lets the engine look and run whatever it queued. */
  const settle = async () => {
    for (let i = 0; i < 3; i++) {
      await new Promise((res) => setTimeout(res, 5));
      await engine.idle();
    }
  };
  return { engine, ran, events, settle };
}

const compactions = (events: EngineEvent[]): MessageRecord[] =>
  events.flatMap((event) => (event.type === 'message' && event.record.auto === 'compact' && event.record.status === 'queued' ? [event.record] : []));

describe('automatic compaction', () => {
  test('past the fraction, the engine runs the agent’s /compact once', async () => {
    const { engine, ran, events, settle } = await setup(0.7);
    await engine.ask(USER, 'a', '800');
    await settle();
    expect(ran).toEqual(['800', '/compact']);
    expect(compactions(events)).toEqual([expect.objectContaining({ from: ENGINE, to: 'a', kind: 'send', text: '/compact', auto: 'compact' })]);
    expect(turnsEnded(events).map((turn) => turn.text)).toEqual(['ok', 'compacted']);
    expect(engine.agentRecord('a')!.autoCompact).toBe(0.7);
  });

  test('below the fraction, or without autoCompact, nothing', async () => {
    for (const [fraction, used] of [
      [0.7, '600'],
      [undefined, '990'],
    ] as const) {
      const { engine, ran, settle } = await setup(fraction);
      await engine.ask(USER, 'a', used);
      await settle();
      expect(ran).toEqual([used]);
    }
  });

  test('never two in a row, nor right after a /compact of the user', async () => {
    // The compaction leaves the context as full as it was.
    const { engine, ran, settle } = await setup(0.5, { after: 900 });
    await engine.ask(USER, 'a', '800');
    await settle();
    expect(ran).toEqual(['800', '/compact']);
    await engine.ask(USER, 'a', '/compact');
    await settle();
    expect(ran).toEqual(['800', '/compact', '/compact']);
    // A turn of work in between: the next full context compacts again.
    await engine.ask(USER, 'a', '850');
    await settle();
    expect(ran).toEqual(['800', '/compact', '/compact', '850', '/compact']);
  });

  test('not while something waits in the queue: after the last turn of it', async () => {
    const { engine, ran, settle } = await setup(0.7);
    engine.submit('a', '800');
    engine.submit('a', '900');
    await settle();
    expect(ran).toEqual(['800', '900', '/compact']);
  });

  test('not for a CLI without the command, or that does not declare commands', async () => {
    for (const adapterOptions of [{ commands: [{ name: 'clear' }] }, { declares: false }]) {
      const { engine, ran, settle } = await setup(0.5, adapterOptions);
      await engine.ask(USER, 'a', '900');
      await settle();
      expect(ran).toEqual(['900']);
    }
  });

  test('nothing after stop(), even asked for at the end of the turn', async () => {
    const { engine, ran, settle } = await setup(0.5);
    engine.on((event) => {
      if (event.type === 'turn' && event.record.status === 'completed') void engine.stop();
    });
    await engine.ask(USER, 'a', '900').catch(() => {});
    await settle();
    expect(ran).toEqual(['900']);
  });

  test('it counts for no turn budget', async () => {
    const { engine, ran, settle } = await setup(0.5, {}, { maxTurns: 2 });
    const { adapter } = compacting();
    engine.addAgent({ name: 'b', adapter });
    await engine.ask(USER, 'a', '900');
    await settle();
    expect(ran).toEqual(['900', '/compact']);
    // Agents' messages do not start the count again: one more turn fits, as if no compaction had run.
    engine.send('a', 'b', '1');
    await settle();
    expect(() => engine.send('a', 'b', '2')).toThrow(/turn budget/);
  });

  test('autoCompact is checked, and updated without closing the process', async () => {
    const engine = new Engine({ workDir: scratch() });
    closers.push(() => engine.stop());
    const { adapter } = compacting();
    for (const bad of [0.4, 0.96, Number.NaN, '0.7', null]) {
      expect(() => engine.addAgent({ name: 'x', adapter, autoCompact: bad as never })).toThrow(/autoCompact must be/);
    }
    engine.addAgent({ name: 'a', adapter });
    expect(() => engine.updateAgent('a', { autoCompact: 1 })).toThrow(/autoCompact must be/);
    await engine.ask(USER, 'a', '100');
    const events: EngineEvent[] = [];
    engine.on((event) => events.push(event));
    expect(engine.updateAgent('a', { autoCompact: 0.6 })).toBe(true);
    expect(engine.agentRecord('a')!.autoCompact).toBe(0.6);
    expect(engine.updateAgent('a', { autoCompact: null })).toBe(true);
    expect(engine.agentRecord('a')!.autoCompact).toBeUndefined();
    // A message of the user with kind "send" and "/compact" is the user's command, never marked as the engine's.
    await engine.ask(USER, 'a', '/compact');
    expect(engine.snapshot().messages.some((message) => message.auto)).toBe(false);
  });

  test('with the fake Claude CLI: the context it reports after the turn starts the compaction', async () => {
    const engine = new Engine({ workDir: scratch() });
    closers.push(() => engine.stop());
    await engine.start();
    const fake = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
    engine.addAgent({ name: 'a', adapter: new ClaudeAdapter(process.execPath, [fake, '--context-tokens=150000']), autoCompact: 0.7 });
    const events: EngineEvent[] = [];
    engine.on((event) => events.push(event));
    await engine.ask(USER, 'a', 'pid');
    await vi.waitFor(() => expect(turnsEnded(events)).toHaveLength(2));
    await new Promise((res) => setTimeout(res, 200));
    await engine.idle();
    expect(turnsEnded(events)).toHaveLength(2);
    expect(compactions(events)).toHaveLength(1);
    expect(items(events).some((item) => item.event.type === 'notice' && item.event.code === 'compaction')).toBe(true);
  });
});

describe('automatic compaction: what the review of task 20 found', () => {
  test('15. Claude: the decision waits for the reading of the last turn, and a late one of an earlier turn is not taken', async () => {
    const engine = new Engine({ workDir: scratch() });
    closers.push(() => engine.stop());
    await engine.start();
    const fake = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
    // The first turn leaves 90%, the second 1%; each reading comes 80 ms after the question.
    engine.addAgent({
      name: 'a',
      adapter: new ClaudeAdapter(process.execPath, [fake, '--context-seq=180000,2000', '--context-delay=80']),
      autoCompact: 0.7,
    });
    const events: EngineEvent[] = [];
    engine.on((event) => events.push(event));
    engine.submit('a', 'pid');
    engine.submit('a', 'pid');
    await vi.waitFor(() => expect(turnsEnded(events)).toHaveLength(2));
    await engine.idle();
    await new Promise((res) => setTimeout(res, 200));
    await engine.idle();
    expect(compactions(events)).toEqual([]);
    expect(engine.agentRecord('a')!.status?.context?.usedTokens).toBe(2000);
  });

  test('15. a reading that comes after the turn is waited for by idle(): ask, idle and stop compact', async () => {
    const engine = new Engine({ workDir: scratch(), contextWaitMs: 1_000 });
    closers.push(() => engine.stop());
    const ran: string[] = [];
    const adapter: AgentAdapter = {
      kind: 'fake',
      capabilities: { commands: true },
      open(input) {
        input.onCommands?.([{ name: 'compact' }]);
        return {
          alive: true,
          async runTurn(prompt) {
            ran.push(prompt.split('\n').at(-1)!);
            // Told after the turn ended, as Claude does.
            setTimeout(() => input.onStatus?.({ context: { usedTokens: 900, maxTokens: 1000 } }), 30);
            return { text: 'ok', isError: false };
          },
          runCommand(text) {
            ran.push(text);
            return Promise.resolve({ text: 'compacted', isError: false });
          },
          interrupt() {},
          close() {},
        };
      },
    };
    engine.addAgent({ name: 'a', adapter, autoCompact: 0.7 });
    await engine.ask(USER, 'a', 'work');
    await engine.idle();
    await engine.stop();
    expect(ran).toEqual(['work', '/compact']);
  });

  test('15. no reading at all: the wait ends at its limit, with what is known', async () => {
    const engine = new Engine({ workDir: scratch(), contextWaitMs: 50 });
    closers.push(() => engine.stop());
    const { adapter, ran } = compacting();
    engine.addAgent({ name: 'a', adapter, autoCompact: 0.7 });
    const started = Date.now();
    await engine.ask(USER, 'a', '800');
    await engine.idle();
    expect(ran).toEqual(['800', '/compact']);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  test('18. at the fraction exactly is not past it', async () => {
    const { engine, ran, settle } = await setup(0.7);
    await engine.ask(USER, 'a', '700');
    await settle();
    expect(ran).toEqual(['700']);
  });
});

describe('automatic compaction: what the check of the review of task 20 found', () => {
  test('3. a reading asked before a prompt held behind the CLI’s own work is not that prompt’s', async () => {
    const engine = new Engine({ workDir: scratch() });
    closers.push(() => engine.stop());
    await engine.start();
    const fake = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
    engine.addAgent({
      name: 'a',
      adapter: new ClaudeAdapter(process.execPath, [fake, '--context-seq=180000,2000', '--context-delay=200']),
      autoCompact: 0.7,
    });
    const events: EngineEvent[] = [];
    engine.on((event) => events.push(event));
    await engine.ask(USER, 'a', 'bg-50-slow');
    // The CLI works by itself from 50 ms to 350 ms; the reading of the first turn comes at 200 ms.
    await new Promise((res) => setTimeout(res, 100));
    await engine.ask(USER, 'a', 'pid');
    await engine.idle();
    await new Promise((res) => setTimeout(res, 400));
    await engine.idle();
    expect(compactions(events)).toEqual([]);
  });

  test('7. the first reading after a turn decides, and one equal to the last still counts', async () => {
    const engine = new Engine({ workDir: scratch(), contextWaitMs: 5_000 });
    closers.push(() => engine.stop());
    const ran: string[] = [];
    let readings: number[] = [];
    const adapter: AgentAdapter = {
      kind: 'fake',
      capabilities: { commands: true },
      open(input) {
        input.onCommands?.([{ name: 'compact' }]);
        return {
          alive: true,
          async runTurn(prompt) {
            ran.push(prompt.split('\n').at(-1)!);
            const told = readings;
            // Both in one go, after the turn ended.
            setTimeout(() => {
              for (const used of told) input.onStatus?.({ context: { usedTokens: used, maxTokens: 1000 } });
            }, 20);
            return { text: 'ok', isError: false };
          },
          runCommand(text) {
            ran.push(text);
            return Promise.resolve({ text: 'compacted', isError: false });
          },
          interrupt() {},
          close() {},
        };
      },
    };
    engine.addAgent({ name: 'a', adapter, autoCompact: 0.7 });
    readings = [200, 900];
    await engine.ask(USER, 'a', 'one');
    await engine.idle();
    expect(ran).toEqual(['one']);
    // The same reading as the last one, alone: the wait ends with it, not at its limit.
    readings = [900];
    const started = Date.now();
    await engine.ask(USER, 'a', 'two');
    await engine.idle();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(ran).toEqual(['one', 'two', '/compact']);
  });
});
