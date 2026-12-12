import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, vi } from 'vitest';
import { ClaudeAdapter } from '../src/adapters/claude.ts';
import { Engine } from '../src/engine.ts';
import { USER } from '../src/types.ts';

/** Removing the Claude MCP file fails, as on a file another program holds open on Windows. */
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return {
    ...real,
    rmSync: (path: string, options?: object) => {
      if (String(path).includes('mcp-')) throw new Error('EBUSY: resource busy or locked');
      return real.rmSync(path, options);
    },
  };
});

test('a file that cannot be removed when the process dies does not keep the turn from ending', async () => {
  const fake = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
  const engine = new Engine({ workDir: mkdtempSync(join(tmpdir(), 'strelay-')) });
  await engine.start();
  engine.addAgent({ name: 'a', adapter: new ClaudeAdapter(process.execPath, [fake]) });
  await expect(engine.ask(USER, 'a', 'die')).rejects.toThrow(/exited with code 3/);
  expect(await engine.ask(USER, 'a', 'pid')).toMatch(/^\d+$/);
  await engine.stop();
});
