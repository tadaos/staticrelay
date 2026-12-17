// A disk that fills up in the middle of writing a secret: the review of task 19 (part B, item 4).
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { Engine } from '../src/engine.ts';
import { USER, type EngineEvent } from '../src/types.ts';
import { bridged, until, type ToolAnswer } from './bridged.ts';

const disk = vi.hoisted(() => ({ full: false, written: [] as string[] }));

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return {
    ...real,
    writeFileSync: (path: string, data: string, options?: object) => {
      if (disk.full && String(path).includes(`${sep}secrets${sep}`)) {
        // Five bytes get out, then the disk is full.
        real.writeFileSync(path, String(data).slice(0, 5), options as never);
        disk.written.push(String(path));
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }
      return real.writeFileSync(path, data, options as never);
    },
  };
});

const dirs: string[] = [];
afterEach(() => {
  disk.full = false;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test('a write that fails half way removes the file at once and refuses the request; the agent hears why', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'strelay-'));
  dirs.push(workDir);
  const engine = new Engine({ workDir, approvals: true, secretRequests: true });
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));
  await engine.start();
  const answers: ToolAnswer[] = [];
  let release!: () => void;
  const { adapter } = bridged(async ({ tool }) => {
    answers.push(await tool('request_secret', { label: 'k', reason: 'r' }));
    await new Promise<void>((resolve) => (release = resolve));
    return { text: 'ok', isError: false };
  });
  engine.addAgent({ name: 'a', adapter });
  const done = engine.ask(USER, 'a', 'go');
  const pending = () => events.flatMap((event) => (event.type === 'request' && event.record.status === 'pending' ? [event.record] : []));
  await until(() => pending().length === 1);
  disk.full = true;
  expect(() => engine.provideSecret(pending()[0]!.id, 'a value of some length')).toThrow(/ENOSPC.*the request was refused/);
  // Gone now, with the turn still running.
  expect(disk.written).toHaveLength(1);
  expect(existsSync(disk.written[0]!)).toBe(false);
  await until(() => answers.length === 1);
  expect(answers[0]).toMatchObject({ isError: true, text: expect.stringMatching(/could not be written to its file \(ENOSPC\)/) });
  expect(engine.snapshot().requests).toMatchObject([{ status: 'resolved', provided: false }]);
  expect(engine.provideSecret(pending()[0]!.id, 'again')).toBe(false);
  release();
  await done;
  await engine.stop();
  const root = join(workDir, 'secrets');
  expect(existsSync(root) ? readdirSync(root) : []).toEqual([]);
});
