import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test, vi } from 'vitest';
import { ClaudeAdapter } from '../src/adapters/claude.ts';
import { CodexAdapter } from '../src/adapters/codex.ts';
import type { JsonlOptions } from '../src/adapters/process.ts';
import { Engine } from '../src/engine.ts';
import { USER, type EngineEvent } from '../src/types.ts';
import { items } from './helpers.ts';

/**
 * Writes to the CLI can be made to fail, as when its stdin is already closed
 * (`write` says so) or breaks before the line is out (the `failed` callback).
 * A real child does not give that on demand: on Windows a child that closes its
 * own stdin leaves the pipe writable, and one that exits is seen as dead first.
 */
const writes = vi.hoisted(() => ({ failing: undefined as undefined | 'closed' | 'broken' }));

vi.mock('../src/adapters/process.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/adapters/process.ts')>();
  return {
    ...real,
    openJsonl: (options: JsonlOptions) => {
      const child = real.openJsonl(options);
      return {
        ...child,
        closed: child.closed,
        write: (value: unknown, failed?: () => void) => {
          if (writes.failing === 'closed') return false;
          if (writes.failing === 'broken') {
            setImmediate(() => failed?.());
            return true;
          }
          return child.write(value, failed);
        },
      };
    },
  };
});

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

const engines: Engine[] = [];
afterEach(async () => {
  writes.failing = undefined;
  for (const engine of engines.splice(0)) await engine.stop();
});

test.each(
  ['claude', 'codex'].flatMap((kind) => (['closed', 'broken'] as const).map((how) => [kind, how] as const)),
)('%s: a steer whose write fails (%s) surely did not arrive: it goes to the queue', async (kind, how) => {
  const engine = new Engine({ workDir: mkdtempSync(join(tmpdir(), 'strelay-')) });
  engines.push(engine);
  await engine.start();
  engine.addAgent({
    name: 'a',
    adapter:
      kind === 'claude'
        ? new ClaudeAdapter(process.execPath, [fixture('fake-claude.mjs')])
        : new CodexAdapter(process.execPath, [fixture('fake-codex.mjs')], false),
    // Were the failure missed, the request would wait this long and then count as delivered.
    options: kind === 'codex' ? { requestTimeoutMs: { 'turn/steer': 500 } } : undefined,
  });
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));
  void engine.ask(USER, 'a', 'steer-wait').catch(() => {});
  for (let i = 0; i < 200 && !items(events).some(({ event }) => event.type === 'text' && event.text === 'waiting'); i++) {
    await new Promise((res) => setTimeout(res, 10));
  }
  writes.failing = how;
  const outcome = await Promise.race([
    engine.dispatch('a', 'pid', { mode: 'steer' }).then(({ delivery }) => delivery),
    new Promise((res) => setTimeout(() => res('pending'), 2000)),
  ]);
  writes.failing = undefined;
  expect(outcome).toBe('queued');
});
