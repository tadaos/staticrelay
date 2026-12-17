import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test } from 'vitest';
import { clientsCommand, type ClientsCommandArgs } from '../src/cli-clients.ts';
import { Engine } from '../src/engine.ts';
import { PROTOCOL_VERSION, type ConnectionFile } from '../src/protocol.ts';
import { startServer } from '../src/server.ts';

const TOKEN = 'owner-token';
const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

/** A running server with its `server.json` where `strelay clients` looks for it. */
async function running(options: { withToken?: boolean; remote?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'strelay-'));
  closers.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const engine = new Engine({ workDir: join(dir, '.relay') });
  const server = await startServer(engine, {
    token: TOKEN,
    adapters: {},
    ...(options.remote === false ? {} : { remote: { transport: 'proxy' } }),
  });
  closers.push(() => engine.stop(), () => server.close());
  mkdirSync(join(dir, '.relay'), { recursive: true });
  const connection: ConnectionFile = { port: server.port, pid: process.pid, protocol: PROTOCOL_VERSION };
  if (options.withToken !== false) connection.token = TOKEN;
  writeFileSync(join(dir, '.relay', 'server.json'), JSON.stringify(connection));
  return { dir, engine, server };
}

async function clients(args: Omit<ClientsCommandArgs, 'dir'> & { dir: string }, token = TOKEN) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await clientsCommand(args, {
    log: (text) => out.push(text),
    error: (text) => err.push(text),
    readToken: async () => `${token}\n`,
    usage: 'uso',
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

/** Redeems a code on the remote port, as a device. */
async function redeem(port: number, pairingCode: string): Promise<{ id: string }> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}`);
  closers.push(() => socket.close());
  await new Promise((res) => (socket.onopen = res));
  return new Promise((res, rej) => {
    socket.onmessage = (message) => {
      const frame = JSON.parse(String(message.data));
      if (frame.error) rej(frame.error);
      else res(frame.result.client);
    };
    socket.send(JSON.stringify({ id: 1, method: 'auth', params: { pairingCode } }));
  });
}

test('invite shows the code and its deadline; list, set-permissions, revoke and cancel-invite manage the devices', async () => {
  const { dir, server } = await running();
  const invited = await clients({ action: 'invite', dir, permissions: 'read,send', label: 'tablet' });
  expect(invited.code).toBe(0);
  const code = /codigo de pareamento: (\w{4}-\w{4})/.exec(invited.out)![1]!;
  expect(invited.out).toContain('permissoes: read,send');
  const client = await redeem(server.remotePort!, code);

  const listed = await clients({ action: 'list', dir });
  expect(listed.out).toContain(client.id);
  expect(listed.out).toContain('tablet');
  expect(listed.out).toContain('read,send');

  const changed = await clients({ action: 'set-permissions', dir, id: client.id, permissions: 'read,respond' });
  expect(changed.code).toBe(0);
  expect(changed.out).toContain('read,respond');

  expect((await clients({ action: 'revoke', dir, id: client.id })).code).toBe(0);
  const unknown = await clients({ action: 'revoke', dir, id: client.id });
  expect(unknown.code).toBe(1);
  expect(unknown.err).toContain('desconhecido');
  expect((await clients({ action: 'list', dir })).out).toBe('nenhum aparelho pareado');

  await clients({ action: 'invite', dir });
  expect((await clients({ action: 'cancel-invite', dir })).out).toBe('convite cancelado');
  expect((await clients({ action: 'cancel-invite', dir })).out).toBe('nao havia convite pendente');
});

test('with the token handed to the server on stdin, the owner gives it on stdin too', async () => {
  const { dir } = await running({ withToken: false });
  const without = await clients({ action: 'list', dir });
  expect(without.code).toBe(2);
  expect(without.err).toContain('--token-stdin');
  expect((await clients({ action: 'list', dir, tokenStdin: true })).code).toBe(0);
  const wrong = await clients({ action: 'list', dir, tokenStdin: true }, 'wrong');
  expect(wrong.code).toBe(1);
  expect(wrong.err).toContain('unauthorized');
});

test('mistakes are said in Portuguese: no server, no remote listener, missing id or permissions, admin', async () => {
  const nowhere = mkdtempSync(join(tmpdir(), 'strelay-'));
  closers.push(() => rmSync(nowhere, { recursive: true, force: true }));
  expect((await clients({ action: 'list', dir: nowhere })).err).toContain('nenhum servidor encontrado');
  expect((await clients({ action: 'nothing', dir: nowhere })).code).toBe(2);
  expect((await clients({ action: 'revoke', dir: nowhere })).code).toBe(2);
  expect((await clients({ action: 'set-permissions', dir: nowhere, id: 'x' })).code).toBe(2);
  const { dir } = await running({ remote: false });
  expect((await clients({ action: 'invite', dir })).err).toContain('no remote listener');
  const remote = await running();
  expect((await clients({ action: 'invite', dir: remote.dir, permissions: 'read,admin' })).err).toContain('admin');
});

test('strelay serve --remote-port announces the second port; a bad one stops the start cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'strelay-'));
  closers.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const start = (args: string[]) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'serve', '--dir', dir, ...args, '--token-stdin'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      closers.push(() => void child.kill());
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (data: Buffer) => {
        stdout += data.toString();
        if (stdout.includes('"listening"')) child.stdin.end();
      });
      child.stderr.on('data', (data: Buffer) => (stderr += data.toString()));
      child.on('close', (code) => resolve({ code, stdout, stderr }));
      child.stdin.write('secret-token\n');
    });
  const up = await start(['--remote-port', '0']);
  const line = JSON.parse(up.stdout.split('\n').find((text) => text.includes('"listening"'))!) as { listening: number; remotePort: number };
  expect(line.remotePort).toBeGreaterThan(0);
  expect(line.remotePort).not.toBe(line.listening);
  expect(up.code).toBe(0);
  const bad = await start(['--remote-port', 'abc']);
  expect(bad.code).toBe(1);
  expect(bad.stderr).toContain('o servidor nao subiu');
}, 30_000);
