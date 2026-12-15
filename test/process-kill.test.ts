import { afterEach, expect, test, vi } from 'vitest';

/** Every program `process.ts` starts, to tell whether it went for `taskkill`. */
const started = vi.hoisted(() => [] as string[]);

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  return {
    ...real,
    spawn: (...args: Parameters<typeof real.spawn>) => {
      started.push(String(args[0]));
      return real.spawn(...args);
    },
  };
});

const { openJsonl } = await import('../src/adapters/process.ts');

afterEach(() => {
  started.length = 0;
  vi.restoreAllMocks();
});

test('kill() does nothing once the process exited: its pid may be another process', async () => {
  const signals = vi.spyOn(process, 'kill');
  const child = openJsonl({ command: process.execPath, args: ['-e', 'process.exit(4)'], cwd: process.cwd(), onJson: () => {} });
  await child.exited;
  expect(child.running).toBe(false);
  started.length = 0;
  child.kill();
  expect(started).toEqual([]);
  expect(signals).not.toHaveBeenCalled();
  await child.closed;
});

test('kill() does nothing either once the process was ended by a signal', async () => {
  const signals = vi.spyOn(process, 'kill');
  const child = openJsonl({
    command: process.execPath,
    args: ['-e', "process.kill(process.pid, 'SIGTERM'); setInterval(() => {}, 1000)"],
    cwd: process.cwd(),
    onJson: () => {},
  });
  await child.exited;
  started.length = 0;
  signals.mockClear();
  child.kill();
  expect(started).toEqual([]);
  expect(signals).not.toHaveBeenCalled();
  await child.closed;
});

test('kill() of a running process still takes its tree down', async () => {
  const child = openJsonl({ command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], cwd: process.cwd(), onJson: () => {} });
  started.length = 0;
  child.kill();
  await child.exited;
  expect(child.running).toBe(false);
  if (process.platform === 'win32') expect(started).toEqual(['taskkill']);
});
