import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, expect, test } from 'vitest';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const fakes = fileURLToPath(new URL('./fixtures/fake-clis.mjs', import.meta.url));

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Runs `strelay run` on a config of one Claude agent (the fake CLI), with `stdin` typed on the terminal. */
function run(args: string[], stdin: string): Promise<{ code: number | null; stdout: string; stderr: string; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'strelay-'));
  dirs.push(dir);
  const config = join(dir, 'config.json');
  writeFileSync(config, JSON.stringify({ agents: [{ name: 'a', adapter: 'claude' }] }));
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', '--import', pathToFileURL(fakes).href, cli, 'run', config, ...args],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (data: Buffer) => {
      stdout += data.toString();
      // Typed once the terminal asks.
      if (stdin && stdout.includes('digite o valor')) {
        child.stdin.end(stdin);
        stdin = '';
      }
    });
    child.stderr.on('data', (data: Buffer) => (stderr += data.toString()));
    child.on('close', (code) => resolve({ code, stdout, stderr, dir }));
    if (!stdin) child.stdin.end();
  });
}

/** Every file the run left under the config's folder, as text. */
const everything = (dir: string): string =>
  (readdirSync(dir, { recursive: true, withFileTypes: true }) as Array<{ isFile(): boolean; parentPath: string; name: string }>)
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(join(entry.parentPath, entry.name)).toString('latin1'))
    .join('\n');

test('strelay run asks for the secret on the terminal; the value is in no log, state or output', async () => {
  const value = `value-${randomUUID()}`;
  const { code, stdout, stderr, dir } = await run(['secret'], `${value}\n`);
  expect(stderr).toBe('');
  expect(code).toBe(0);
  // The agent's reason has a line break: shown on one line (review of task 19, N7b).
  expect(stdout).toContain('pede o segredo "token": to check it');
  expect(stdout).toMatch(/=== resposta de a ===\nlength 42 file /);
  expect(stdout).toContain('segredo "token" entregue em arquivo');
  expect(stdout).not.toContain(value);
  const all = everything(dir);
  expect(all).toContain('"kind":"secret"');
  expect(all).not.toContain(value);
  expect(existsSync(join(dir, '.relay', 'secrets')) ? readdirSync(join(dir, '.relay', 'secrets')) : []).toEqual([]);
}, 30_000);

test('strelay run --output-schema prints the JSON the agent handed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'strelay-'));
  dirs.push(dir);
  const schema = join(dir, 'schema.json');
  writeFileSync(schema, JSON.stringify({ type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] }));
  const { code, stdout, stderr } = await run(['--output-schema', schema, 'output {"n": 4}'], '');
  expect(stderr).toBe('');
  expect(code).toBe(0);
  expect(stdout).toContain('=== saida estruturada ===\n{\n  "n": 4\n}');
}, 30_000);
