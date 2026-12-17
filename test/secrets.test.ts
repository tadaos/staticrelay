import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test } from 'vitest';
import { ClaudeAdapter } from '../src/adapters/claude.ts';
import { CodexAdapter } from '../src/adapters/codex.ts';
import { Engine, StateFailure } from '../src/engine.ts';
import { USER, type EngineEvent, type RequestRecord } from '../src/types.ts';
import { bridged, until, type ToolAnswer } from './bridged.ts';

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'strelay-'));
  dirs.push(dir);
  return dir;
};
const engines: Engine[] = [];
afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Secret = Extract<RequestRecord, { kind: 'secret' }>;
const secretAsked = (event: EngineEvent): Secret | undefined =>
  event.type === 'request' && event.record.kind === 'secret' && event.record.status === 'pending' ? event.record : undefined;

function open(options: ConstructorParameters<typeof Engine>[0] = {}) {
  const workDir = options.workDir ?? tempDir();
  const engine = new Engine({ approvals: true, secretRequests: true, ...options, workDir });
  engines.push(engine);
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));
  const asked = () => events.flatMap((event) => secretAsked(event) ?? []);
  return { engine, events, asked, workDir };
}

/** The secret files of every engine under `workDir`. */
const secretFiles = (workDir: string): string[] => {
  const root = join(workDir, 'secrets');
  if (!existsSync(root)) return [];
  return readdirSync(root).flatMap((dir) => readdirSync(join(root, dir)).map((file) => join(root, dir, file)));
};

const pathIn = (answer: ToolAnswer) => /in the file (\S+)\. Use it/.exec(answer.text)?.[1];

/** Asks for a secret per line of the prompt's last line ("secret", "secret secret"...), reads each file and keeps what it got. */
function secretAgent() {
  const answers: ToolAnswer[] = [];
  const contents: Array<string | undefined> = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const { adapter, opened } = bridged(async ({ prompt, tool }) => {
    const action = prompt.split('\n').at(-1)!;
    const count = action.split(' ').filter((word) => word === 'secret').length;
    const asks = Array.from({ length: count }, () => tool('request_secret', { label: 'deploy token', reason: 'to push the build' }));
    for (const answer of await Promise.all(asks)) {
      answers.push(answer);
      const path = pathIn(answer);
      contents.push(path ? readFileSync(path, 'utf8') : undefined);
    }
    if (action.endsWith('hold')) await held;
    return { text: answers.map((answer) => (answer.isError ? 'refused' : 'got it')).join(','), isError: false };
  });
  return { adapter, opened, answers, contents, release };
}

test('a secret reaches the agent as a file, and its value is nowhere the engine stores or emits', async () => {
  const dir = tempDir();
  const dbPath = join(dir, 'state.db');
  const { engine, events, asked, workDir } = open({ dbPath });
  await engine.start();
  const agent = secretAgent();
  engine.addAgent({ name: 'a', adapter: agent.adapter });
  const value = `value-${randomUUID()}`;
  const done = engine.ask(USER, 'a', 'secret hold');
  await until(() => asked().length === 1);
  expect(asked()[0]).toMatchObject({ kind: 'secret', label: 'deploy token', reason: 'to push the build', agent: 'a' });
  expect(engine.provideSecret(asked()[0]!.id, value)).toBe(true);
  // Settled once.
  expect(engine.provideSecret(asked()[0]!.id, value)).toBe(false);
  expect(engine.answerQuestion(asked()[0]!.id, undefined)).toBe(false);
  await until(() => agent.answers.length === 1);
  const answer = agent.answers[0]!;
  expect(answer.isError).toBe(false);
  expect(answer.text).not.toContain(value);
  const path = pathIn(answer)!;
  expect(agent.contents[0]).toBe(value);
  expect(path.startsWith(join(workDir, 'secrets'))).toBe(true);
  if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
  // While the turn holds it, the file is there; when it ends, it is gone.
  expect(existsSync(path)).toBe(true);
  agent.release();
  expect(await done).toBe('got it');
  expect(existsSync(path)).toBe(false);

  const resolved = engine.snapshot().requests.find((request) => request.kind === 'secret');
  expect(resolved).toEqual({ ...asked()[0], status: 'resolved', provided: true });
  // Everything the engine wrote or handed out: the file and its log (before and after closing), events, snapshot.
  const raw = () =>
    ['', '-wal', '-shm', '-journal']
      .map((suffix) => `${dbPath}${suffix}`)
      .filter((file) => existsSync(file))
      .map((file) => readFileSync(file).toString('latin1'))
      .join('');
  expect(raw()).not.toContain(value);
  expect(JSON.stringify(events)).not.toContain(value);
  expect(JSON.stringify(engine.snapshot())).not.toContain(value);
  expect(JSON.stringify(engine.eventsAfter(0))).not.toContain(value);
  await engine.stop();
  expect(raw()).not.toContain(value);
  expect(secretFiles(workDir)).toEqual([]);
});

test('the host refuses a secret with no answers; answers are not a value', async () => {
  const { engine, asked } = open();
  await engine.start();
  const agent = secretAgent();
  engine.addAgent({ name: 'a', adapter: agent.adapter });
  const done = engine.ask(USER, 'a', 'secret');
  await until(() => asked().length === 1);
  const id = asked()[0]!.id;
  expect(() => engine.answerQuestion(id, { x: ['y'] })).toThrow(/asks for a secret/);
  expect(engine.answerQuestion(id, undefined)).toBe(true);
  expect(await done).toBe('refused');
  expect(agent.answers[0]!.text).toMatch(/no value of "deploy token" was given/);
  expect(engine.snapshot().requests).toMatchObject([{ id, status: 'resolved', provided: false }]);
  expect(engine.provideSecret(id, 'late')).toBe(false);
});

test('a secret request expires with its turn; an answer after that is refused and writes nothing', async () => {
  const { engine, asked, workDir } = open();
  await engine.start();
  // Asks and ends the turn without waiting for the answer.
  let pending: Promise<ToolAnswer> | undefined;
  const { adapter } = bridged(async ({ tool }) => {
    pending = tool('request_secret', { label: 'x', reason: 'y' });
    await until(() => asked().length === 1);
    return { text: 'done', isError: false };
  });
  engine.addAgent({ name: 'a', adapter });
  expect(await engine.ask(USER, 'a', 'go')).toBe('done');
  const id = asked()[0]!.id;
  expect(engine.snapshot().requests).toMatchObject([{ id, status: 'expired' }]);
  expect(engine.provideSecret(id, 'too late')).toBe(false);
  expect((await pending!).isError).toBe(true);
  expect(secretFiles(workDir)).toEqual([]);
});

test('the file goes when the session closes: the agent removed while its turn holds it', async () => {
  const { engine, asked, workDir } = open();
  await engine.start();
  const agent = secretAgent();
  engine.addAgent({ name: 'a', adapter: agent.adapter });
  const done = engine.ask(USER, 'a', 'secret hold').catch((error: Error) => error.message);
  await until(() => asked().length === 1);
  engine.provideSecret(asked()[0]!.id, 'v');
  await until(() => agent.answers.length === 1);
  const path = pathIn(agent.answers[0]!)!;
  expect(existsSync(path)).toBe(true);
  engine.removeAgent('a');
  // At once, not when the abandoned turn records its end.
  expect(existsSync(path)).toBe(false);
  expect(await done).toMatch(/removed/);
  expect(secretFiles(workDir)).toEqual([]);
});

test('stop() removes the files of the turns it abandons, and the engine folder', async () => {
  const { engine, asked, workDir } = open();
  await engine.start();
  const agent = secretAgent();
  engine.addAgent({ name: 'a', adapter: agent.adapter });
  const done = engine.ask(USER, 'a', 'secret hold').catch(() => 'stopped');
  await until(() => asked().length === 1);
  engine.provideSecret(asked()[0]!.id, 'v');
  await until(() => agent.answers.length === 1);
  expect(secretFiles(workDir)).toHaveLength(1);
  await engine.stop();
  await done;
  expect(secretFiles(workDir)).toEqual([]);
  expect(existsSync(join(workDir, 'secrets')) ? readdirSync(join(workDir, 'secrets')) : []).toEqual([]);
});

test('a request of an agent removed and added again under its name is refused; nothing is written', async () => {
  const { engine, asked, workDir } = open();
  await engine.start();
  const agent = secretAgent();
  engine.addAgent({ name: 'a', adapter: agent.adapter });
  const first = engine.ask(USER, 'a', 'secret hold').catch(() => 'gone');
  await until(() => asked().length === 1);
  const id = asked()[0]!.id;
  engine.removeAgent('a');
  await first;
  engine.addAgent({ name: 'a', adapter: agent.adapter });
  expect(engine.provideSecret(id, 'v')).toBe(false);
  expect(secretFiles(workDir)).toEqual([]);
  expect(engine.snapshot().requests).toMatchObject([{ id, status: 'expired' }]);
});

test('limits: the value at most 64 KiB and not empty, eight secrets a turn, label and reason checked', async () => {
  const { engine, asked, workDir } = open();
  await engine.start();
  const answers: ToolAnswer[] = [];
  let ninth: ToolAnswer | undefined;
  const { adapter: eight } = bridged(async ({ tool }) => {
    const asks = Array.from({ length: 8 }, () => tool('request_secret', { label: 'k', reason: 'r' }));
    await until(() => asked().length === 8);
    // The ninth is refused at once, with nothing recorded.
    ninth = await tool('request_secret', { label: 'k', reason: 'r' });
    answers.push(...(await Promise.all(asks)));
    return { text: 'done', isError: false };
  });
  engine.addAgent({ name: 'a', adapter: eight });
  const done = engine.ask(USER, 'a', 'go');
  await until(() => ninth !== undefined);
  expect(ninth).toMatchObject({ isError: true, text: expect.stringMatching(/at most 8 secrets/) });
  const id = asked()[0]!.id;
  expect(() => engine.provideSecret(id, '')).toThrow(/non-empty/);
  expect(() => engine.provideSecret(id, 'x'.repeat(64 * 1024 + 1))).toThrow(/64|65536/);
  // Not taken: still pending, and nothing written.
  expect(secretFiles(workDir)).toEqual([]);
  expect(engine.provideSecret(id, 'x'.repeat(64 * 1024))).toBe(true);
  for (const request of asked().slice(1)) engine.answerQuestion(request.id, undefined);
  expect(await done).toBe('done');
  expect(answers.map((answer) => answer.isError).sort()).toEqual([false, ...Array(7).fill(true)]);
  expect(secretFiles(workDir)).toEqual([]);
  expect(asked()).toHaveLength(8);

  const bad: ToolAnswer[] = [];
  const { adapter } = bridged(async ({ tool }) => {
    bad.push(await tool('request_secret', { label: 'x'.repeat(101), reason: 'r' }));
    bad.push(await tool('request_secret', { label: 'a\u0007b', reason: 'r' }));
    bad.push(await tool('request_secret', { label: 'ok', reason: 'line\u001b[31m' }));
    bad.push(await tool('request_secret', { label: '  ', reason: 'r' }));
    return { text: 'done', isError: false };
  });
  engine.addAgent({ name: 'b', adapter });
  await engine.ask(USER, 'b', 'go');
  expect(bad.map((answer) => answer.isError)).toEqual([true, true, true, true]);
  expect(bad[0]!.text).toMatch(/label must have at most 100/);
  expect(bad[1]!.text).toMatch(/label must not have control/);
  expect(bad[2]!.text).toMatch(/reason must not have control/);
  expect(asked()).toHaveLength(8);
});

test('without a host that answers requests, request_secret is refused at once', async () => {
  const { engine, events } = open({ approvals: false });
  await engine.start();
  const agent = secretAgent();
  engine.addAgent({ name: 'a', adapter: agent.adapter });
  expect(await engine.ask(USER, 'a', 'secret')).toBe('refused');
  expect(agent.answers[0]!.text).toMatch(/nobody answers requests/);
  expect(events.some((event) => event.type === 'request')).toBe(false);
});

test('request_secret from a session that is over is refused', async () => {
  const { engine, asked } = open();
  await engine.start();
  const { adapter, opened } = bridged(async () => ({ text: 'ok', isError: false }));
  engine.addAgent({ name: 'a', adapter });
  await engine.ask(USER, 'a', 'go');
  // Between turns: no turn to hold the secret.
  const { callTool } = await import('./bridged.ts');
  const between = await callTool(opened[0]!.mcp.url, 'request_secret', { label: 'x', reason: 'y' });
  expect(between).toMatchObject({ isError: true, text: expect.stringMatching(/no turn is running|no turn was running/) });
  engine.resetSession('a');
  await expect(callTool(opened[0]!.mcp.url, 'request_secret', { label: 'x', reason: 'y' })).rejects.toThrow();
  expect(asked()).toEqual([]);
});

/** Makes the engine's writes of what `when` matches fail, as a full disk would. */
function failWrites(dbPath: string, when: string): void {
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TRIGGER fail_writes BEFORE INSERT ON records WHEN ${when} BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
  db.close();
}

test('an answer whose write fails throws the StateFailure, leaves no file, and the agent hears no value', async () => {
  const dbPath = join(tempDir(), 'state.db');
  const { engine, asked, workDir } = open({ dbPath });
  await engine.start();
  const agent = secretAgent();
  engine.addAgent({ name: 'a', adapter: agent.adapter });
  const done = engine.ask(USER, 'a', 'secret').catch((error: unknown) => error);
  await until(() => asked().length === 1);
  failWrites(dbPath, `NEW.type = 'request'`);
  expect(() => engine.provideSecret(asked()[0]!.id, 'never-stored')).toThrow(StateFailure);
  expect(secretFiles(workDir)).toEqual([]);
  expect(await done).toBeInstanceOf(StateFailure);
  await engine.stop();
  expect(agent.answers[0]?.isError ?? true).toBe(true);
  expect(secretFiles(workDir)).toEqual([]);
  expect(() => engine.provideSecret(asked()[0]!.id, 'v')).toThrow(StateFailure);
});

test('a start removes the secret files a crashed run left behind, and keeps those of a live engine', async () => {
  const workDir = tempDir();
  // A run that crashed: its folder names a process that is gone.
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  const dead = child.pid!;
  child.kill();
  await new Promise((resolve) => child.once('exit', resolve));
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const crashed = join(workDir, 'secrets', `${dead}-abcdef`);
  mkdirSync(crashed, { recursive: true });
  writeFileSync(join(crashed, 'leftover'), 'v');
  // A live engine's (this process).
  const live = join(workDir, 'secrets', `${process.pid}-123456`);
  mkdirSync(live, { recursive: true });
  writeFileSync(join(live, 'kept'), 'v');

  const { engine } = open({ workDir });
  await engine.start();
  expect(existsSync(crashed)).toBe(false);
  expect(existsSync(join(live, 'kept'))).toBe(true);
});

test('a crash in the middle of a turn that holds a secret: the next start removes the file', async () => {
  const workDir = tempDir();
  const script = fixture('secret-crash.ts');
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script, workDir], { stdio: ['ignore', 'pipe', 'inherit'] });
  const path = await new Promise<string>((resolve, reject) => {
    let out = '';
    child.stdout.on('data', (data: Buffer) => {
      out += data.toString();
      const match = /holding (\S+)\n/.exec(out);
      if (match) resolve(match[1]!);
    });
    child.once('exit', () => reject(new Error(`exited before holding a secret: ${out}`)));
  });
  expect(existsSync(path)).toBe(true);
  child.kill('SIGKILL');
  await new Promise((resolve) => child.once('exit', resolve));
  expect(existsSync(path)).toBe(true);
  const { engine } = open({ workDir });
  await engine.start();
  expect(existsSync(path)).toBe(false);
}, 30_000);

test.each(['claude', 'codex'])('%s: the agent asks for a secret through the engine\'s MCP server and reads the file', async (kind) => {
  const { engine, asked, workDir } = open();
  await engine.start();
  engine.addAgent({
    name: 'a',
    adapter:
      kind === 'claude'
        ? new ClaudeAdapter(process.execPath, [fixture('fake-claude.mjs')])
        : new CodexAdapter(process.execPath, [fixture('fake-codex.mjs')], false),
  });
  engine.on((event) => {
    const request = secretAsked(event);
    if (request) engine.provideSecret(request.id, 'twelve chars');
  });
  const answer = await engine.ask(USER, 'a', 'secret');
  const [, length, path] = /^length (\d+) file (\S+)$/.exec(answer) ?? [];
  expect(length).toBe('12');
  expect(existsSync(path!)).toBe(false);
  expect(asked()).toHaveLength(1);
  expect(secretFiles(workDir)).toEqual([]);
}, 30_000);
