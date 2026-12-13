import { spawn } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Engine, StateFailure } from '../src/engine.ts';
import {
  USER,
  type AdapterCapabilities,
  type AgentAdapter,
  type EngineEvent,
  type MessageRecord,
  type SessionInput,
  type TurnAttachment,
  type TurnResult,
} from '../src/types.ts';
import { turnsEnded, turnsStarted } from './helpers.ts';

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
/** Folders the tests make: removed once the engines are stopped. */
const made: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'strelay-'));
  made.push(dir);
  return dir;
};
const bytes = (text: string) => new TextEncoder().encode(text);
const PNG = new Uint8Array(Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
const PDF = bytes('%PDF-1.4\n%%EOF\n');
const tick = (ms = 5) => new Promise((res) => setTimeout(res, ms));

const engines: Engine[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const engine of engines.splice(0)) await engine.stop();
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});
function open(options: ConstructorParameters<typeof Engine>[0] = {}): Engine {
  const engine = new Engine({ workDir: tempDir(), ...options });
  engines.push(engine);
  return engine;
}

/** Every file under the attachments folder of `workDir`. */
function stored(workDir: string): string[] {
  const root = join(workDir, 'attachments');
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

/** Where the content of attachment `id` is, found by looking in the folder. */
function pathOf(workDir: string, id: string): string {
  const path = stored(workDir).find((file) => file.slice(dirname(file).length + 1).startsWith(id));
  if (!path) throw new Error(`no file for ${id}`);
  return path;
}

interface Call {
  kind: 'turn' | 'steer';
  prompt: string;
  attachments?: TurnAttachment[];
  /** The content of each attachment as the adapter could read it, in hex. */
  contents?: string[];
}

/**
 * An adapter that records what each turn and each steer got. The last line of a
 * prompt picks the turn: "hang" ends only by `end()`, an interrupt or a close.
 */
function recorder(capabilities: AdapterCapabilities = {}, steered: (text: string) => boolean | Promise<boolean> = () => true) {
  const calls: Call[] = [];
  const opens: SessionInput[] = [];
  let release: ((result: TurnResult) => void) | undefined;
  const read = (attachments?: TurnAttachment[]) => attachments?.map((a) => readFileSync(a.path).toString('hex'));
  const adapter: AgentAdapter = {
    kind: 'fake',
    capabilities,
    open: (input) => {
      opens.push(input);
      return {
        alive: true,
        runTurn(prompt, _onEvent, attachments) {
          calls.push({ kind: 'turn', prompt, attachments, contents: read(attachments) });
          const action = prompt.split('\n').at(-1)!;
          if (action === 'hang') return new Promise<TurnResult>((res) => (release = res));
          return Promise.resolve({ text: action, isError: false });
        },
        ...(capabilities.steer
          ? {
              async steer(text: string, _id: string, attachments?: TurnAttachment[]) {
                calls.push({ kind: 'steer', prompt: text, attachments, contents: read(attachments) });
                return steered(text);
              },
            }
          : {}),
        interrupt() {
          release?.({ text: 'interrupted', isError: true, interrupted: true });
        },
        close() {
          release?.({ text: 'closed', isError: true });
        },
      };
    },
  };
  return { adapter, calls, opens, end: (text = 'done') => release?.({ text, isError: false }) };
}

const IMAGES_AND_PDF: AdapterCapabilities = { steer: true, attachments: { images: true, files: ['application/pdf'], steer: true } };

function watch(engine: Engine): EngineEvent[] {
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));
  return events;
}
const messagesOf = (events: EngineEvent[], text: string): MessageRecord[] =>
  events.flatMap((event) => (event.type === 'message' && event.record.text === text ? [event.record] : []));

async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await tick(10);
  expect(check()).toBe(true);
}

describe('adding an attachment', () => {
  test('keeps the content under an id the engine makes, in a folder of the state', async () => {
    const workDir = tempDir();
    const engine = open({ workDir });
    const image = engine.addAttachment({ name: 'cat.png', mimeType: 'IMAGE/PNG; charset=x', data: PNG });
    const file = engine.addAttachment({ name: 'notes.txt', mimeType: 'text/plain', data: bytes('hello') });
    expect(image).toEqual({ id: expect.stringMatching(/^[0-9a-f]{32}$/), kind: 'image', name: 'cat.png', mimeType: 'image/png', size: PNG.length });
    expect(file).toMatchObject({ kind: 'file', mimeType: 'text/plain', size: 5 });
    expect(image.id).not.toBe(file.id);
    const files = stored(workDir);
    expect(files.map((path) => path.slice(dirname(path).length + 1)).sort()).toEqual([`${file.id}.txt`, `${image.id}.png`].sort());
    // One folder per state: <workDir>/attachments/<state id>.
    expect(new Set(files.map((path) => dirname(path))).size).toBe(1);
    expect(dirname(dirname(files[0]!))).toBe(join(workDir, 'attachments'));
    expect(Buffer.from(engine.readAttachment(image.id).data)).toEqual(Buffer.from(PNG));
    expect(engine.readAttachment(file.id)).toEqual({ attachment: file, data: new Uint8Array(bytes('hello')) });
  });

  test("the client's name is only a label: never a path, one line, at most 255 characters", () => {
    const workDir = tempDir();
    const engine = open({ workDir });
    const names = [
      '../../escape.txt',
      '..\\..\\escape.txt',
      '/etc/passwd',
      'C:\\Windows\\system32\\x.txt',
      'CON',
      'NUL.txt',
      'a<b>c:d"e|f?g*h',
      'line\nbreak\r\nand\ttab',
      '\u202Egnp.exe',
      'x'.repeat(10_000),
    ];
    const added = names.map((name) => engine.addAttachment({ name, mimeType: 'text/plain', data: bytes(name) }));
    expect(added.map((attachment) => attachment.name)).toEqual([
      '../../escape.txt',
      '..\\..\\escape.txt',
      '/etc/passwd',
      'C:\\Windows\\system32\\x.txt',
      'CON',
      'NUL.txt',
      'a<b>c:d"e|f?g*h',
      'line break and tab',
      'gnp.exe',
      'x'.repeat(255),
    ]);
    const files = stored(workDir);
    expect(files).toHaveLength(names.length);
    for (const path of files) expect(path.slice(dirname(path).length + 1)).toMatch(/^[0-9a-f]{32}\.txt$/);
    // Nothing was written anywhere else.
    expect(readdirSync(workDir)).toEqual(['attachments']);
    for (const [i, attachment] of added.entries()) expect(engine.readAttachment(attachment.id).data).toEqual(bytes(names[i]!));
  });

  test('refuses what it cannot take, and writes nothing then', () => {
    const workDir = tempDir();
    const engine = open({ workDir, attachments: { maxImageBytes: 20, maxFileBytes: 30 } });
    const refused = (input: unknown) => () => engine.addAttachment(input as Parameters<Engine['addAttachment']>[0]);
    expect(refused({ name: '', mimeType: 'text/plain', data: bytes('x') })).toThrow(/must not be blank/);
    expect(refused({ name: ' \n\t', mimeType: 'text/plain', data: bytes('x') })).toThrow(/must not be blank/);
    expect(refused({ name: 7, mimeType: 'text/plain', data: bytes('x') })).toThrow(/name of an attachment must be a string/);
    expect(refused({ name: 'a', mimeType: 'not a type', data: bytes('x') })).toThrow(/is not a MIME type/);
    expect(refused({ name: 'a', mimeType: '../x', data: bytes('x') })).toThrow(/is not a MIME type/);
    expect(refused({ name: 'a', mimeType: 'text/plain', data: 'x' })).toThrow(/must be bytes/);
    expect(refused({ name: 'a', mimeType: 'text/plain', data: new Uint8Array(31) })).toThrow(/at most 30 bytes; this one has 31/);
    expect(refused({ name: 'a', mimeType: 'image/png', data: new Uint8Array([...PNG, ...new Uint8Array(5)]) })).toThrow(
      /an image may have at most 20 bytes/,
    );
    // The content must be what the type says, for the types an agent gets in the message itself.
    expect(refused({ name: 'a', mimeType: 'image/png', data: bytes('not a png') })).toThrow(/not of the type/);
    expect(refused({ name: 'a', mimeType: 'image/jpeg', data: PNG })).toThrow(/not of the type/);
    expect(refused({ name: 'a', mimeType: 'application/pdf', data: bytes('nope') })).toThrow(/not of the type/);
    expect(stored(workDir)).toEqual([]);
    // At the limit is fine; an image type outside the four is a file.
    expect(engine.addAttachment({ name: 'a', mimeType: 'text/plain', data: new Uint8Array(30) }).size).toBe(30);
    expect(engine.addAttachment({ name: 'b.bmp', mimeType: 'image/bmp', data: bytes('BM') }).kind).toBe('file');
    for (const [mimeType, data] of [
      ['image/gif', bytes('GIF89a')],
      ['image/jpeg', new Uint8Array([0xff, 0xd8, 0xff, 0xe0])],
      ['image/webp', bytes('RIFF\0\0\0\0WEBP')],
    ] as const) {
      expect(engine.addAttachment({ name: 'i', mimeType, data }).kind).toBe('image');
    }
  });

  test('reading checks the id before it touches the disk', () => {
    const engine = open();
    expect(() => engine.readAttachment('../../state.db')).toThrow(/invalid attachment id/);
    expect(() => engine.readAttachment('ABCDEF0123456789ABCDEF0123456789')).toThrow(/invalid attachment id/);
    expect(() => engine.readAttachment(42 as unknown as string)).toThrow(/invalid attachment id/);
    expect(() => engine.readAttachment('0'.repeat(32))).toThrow(/unknown attachment/);
  });
});

describe('a message with attachments', () => {
  test('gets each in the message itself or as its path, as the adapter declares', async () => {
    const workDir = tempDir();
    const engine = open({ workDir });
    const events = watch(engine);
    const { adapter, calls } = recorder({ attachments: { images: true, files: ['application/pdf'] } });
    engine.addAgent({ name: 'a', adapter });
    const image = engine.addAttachment({ name: 'cat.png', mimeType: 'image/png', data: PNG });
    const pdf = engine.addAttachment({ name: 'doc.pdf', mimeType: 'application/pdf', data: PDF });
    const text = engine.addAttachment({ name: 'say "hi"\nnow.txt', mimeType: 'text/plain', data: bytes('hi') });

    expect(await engine.ask(USER, 'a', 'look', 'queue', { attachments: [image.id, pdf.id, text.id] })).toBe('look');
    const [call] = calls;
    expect(call!.attachments).toEqual([
      { ...image, path: expect.stringMatching(new RegExp(`${image.id}\\.png$`)) },
      { ...pdf, path: expect.stringMatching(new RegExp(`${pdf.id}\\.pdf$`)) },
    ]);
    expect(call!.contents).toEqual([Buffer.from(PNG).toString('hex'), Buffer.from(PDF).toString('hex')]);
    // The header first, then the files that go as paths, then the text, last.
    const lines = call!.prompt.split('\n');
    expect(lines[0]).toBe('[relay from=user kind=ask]');
    expect(lines[1]).toBe('[relay attachments] Files the user attached, to read from disk:');
    expect(lines[2]).toBe(`- "say \\"hi\\" now.txt" (text/plain, 2 bytes): ${pathOf(workDir, text.id)}`);
    expect(lines.slice(3)).toEqual(['', 'look']);
    expect(readFileSync(lines[2]!.split(': ').at(-1)!, 'utf8')).toBe('hi');
    expect(messagesOf(events, 'look').at(-1)!.attachments).toEqual([
      { ...image, delivery: 'inline' },
      { ...pdf, delivery: 'inline' },
      { ...text, name: 'say "hi" now.txt', delivery: 'path' },
    ]);
  });

  test('without the capability every attachment goes as its path, and the message still goes', async () => {
    const engine = open();
    const events = watch(engine);
    const { adapter, calls } = recorder();
    engine.addAgent({ name: 'a', adapter });
    const image = engine.addAttachment({ name: 'cat.png', mimeType: 'image/png', data: PNG });
    expect(await engine.ask(USER, 'a', 'look', 'queue', { attachments: [image.id] })).toBe('look');
    expect(calls[0]!.attachments).toBeUndefined();
    expect(calls[0]!.prompt).toContain(`(image/png, ${PNG.length} bytes): `);
    expect(messagesOf(events, 'look').at(-1)!.attachments).toEqual([{ ...image, delivery: 'path' }]);
    // A message without attachments is framed as it always was.
    expect(await engine.ask(USER, 'a', 'plain')).toBe('plain');
    expect(calls[1]!.prompt).toBe('[relay from=user kind=ask]\nplain');
  });

  test('is refused when an attachment cannot go with it, and nothing is queued', async () => {
    const engine = open({ attachments: { maxPerMessage: 2 } });
    const other = open();
    const events = watch(engine);
    const { adapter, calls } = recorder(IMAGES_AND_PDF);
    engine.addAgent({ name: 'a', adapter });
    const mine = engine.addAttachment({ name: 'a.txt', mimeType: 'text/plain', data: bytes('a') });
    const theirs = other.addAttachment({ name: 'b.txt', mimeType: 'text/plain', data: bytes('b') });
    const cases: Array<[unknown, RegExp]> = [
      [[theirs.id], /unknown attachment/],
      [['0'.repeat(32)], /unknown attachment/],
      [['../a.txt'], /invalid attachment id/],
      [[7], /invalid attachment id/],
      [[mine.id, mine.id], /listed twice/],
      [[mine.id, mine.id, mine.id], /at most 2 attachments; this one has 3/],
      ['not a list', /must be a list/],
    ];
    for (const [ids, reason] of cases) {
      expect(() => engine.submit('a', 'x', 'ask', 'queue', ids as string[])).toThrow(reason);
    }
    await expect(engine.dispatch('a', 'x', { attachments: [theirs.id] })).rejects.toThrow(/unknown attachment/);
    await expect(engine.ask(USER, 'a', 'x', 'queue', { attachments: [theirs.id] })).rejects.toThrow(/unknown attachment/);
    // Only messages of the user carry them.
    engine.addAgent({ name: 'b', adapter: recorder().adapter });
    await expect(engine.ask('b', 'a', 'x', 'queue', { attachments: [mine.id] })).rejects.toThrow(/only messages of the user/);
    await tick();
    expect(calls).toEqual([]);
    expect(events.filter((event) => event.type === 'message').every((event) => event.record.status === 'rejected')).toBe(true);
  });

  test('a command takes no attachments, not even by an edit', async () => {
    const engine = open();
    const { adapter, end } = recorder();
    engine.addAgent({ name: 'a', adapter });
    const file = engine.addAttachment({ name: 'a.txt', mimeType: 'text/plain', data: bytes('a') });
    expect(() => engine.submit('a', '/compact', 'ask', 'queue', [file.id])).toThrow(/takes no attachments/);
    const running = engine.ask(USER, 'a', 'hang');
    await tick();
    const queued = engine.submit('a', 'later', 'ask', 'queue', [file.id]);
    expect(() => engine.editMessage(queued.id, '/compact')).toThrow(/takes no attachments/);
    expect(engine.editMessage(queued.id, 'still a message')).toBe(true);
    end();
    await running;
  });

  test('a file deleted from outside fails its turn, saying so, before the agent gets anything', async () => {
    const workDir = tempDir();
    const engine = open({ workDir });
    const events = watch(engine);
    const { adapter, calls, end } = recorder();
    engine.addAgent({ name: 'a', adapter });
    const file = engine.addAttachment({ name: 'gone.txt', mimeType: 'text/plain', data: bytes('a') });
    const running = engine.ask(USER, 'a', 'hang');
    await tick();
    const later = engine.ask(USER, 'a', 'later', 'queue', { attachments: [file.id] });
    rmSync(pathOf(workDir, file.id));
    end();
    await running;
    await expect(later).rejects.toThrow(/content of attachment "gone.txt" .* is gone/);
    expect(calls.map((call) => call.prompt.split('\n').at(-1))).toEqual(['hang']);
    expect(turnsEnded(events).at(-1)).toMatchObject({ status: 'failed', failure: { kind: 'unknown', sessionReusable: true } });
  });
});

describe('a message with attachments into the running turn', () => {
  test('goes in with them when the adapter takes them there', async () => {
    const engine = open();
    const events = watch(engine);
    const { adapter, calls, end } = recorder(IMAGES_AND_PDF);
    engine.addAgent({ name: 'a', adapter });
    const image = engine.addAttachment({ name: 'cat.png', mimeType: 'image/png', data: PNG });
    const text = engine.addAttachment({ name: 'a.txt', mimeType: 'text/plain', data: bytes('a') });
    const running = engine.ask(USER, 'a', 'hang');
    await tick();
    const sent = engine.dispatch('a', 'look', { mode: 'steer', attachments: [image.id, text.id] });
    await tick();
    // Taken by the adapter, it is stored as in the turn when the agent reads it, or, never said, as the turn ends.
    end('both');
    expect(await running).toBe('both');
    const { delivery, message } = await sent;
    expect(delivery).toBe('steered');
    expect(calls.map((call) => call.kind)).toEqual(['turn', 'steer']);
    expect(calls[1]!.attachments).toEqual([{ ...image, path: expect.any(String) }]);
    expect(calls[1]!.contents).toEqual([Buffer.from(PNG).toString('hex')]);
    expect(calls[1]!.prompt).toMatch(/^\[relay from=user kind=ask\]\n\[relay attachments\] .*\n- "a.txt" \(text\/plain, 1 bytes\): .*\n\nlook$/);
    expect(messagesOf(events, 'look').at(-1)).toMatchObject({
      id: message.id,
      status: 'started',
      steered: true,
      attachments: [
        { ...image, delivery: 'inline' },
        { ...text, delivery: 'path' },
      ],
    });
    // Each went once: no other turn ran for it.
    expect(turnsStarted(events)).toHaveLength(1);
  });

  test('waits in the queue when the adapter does not take attachments there, and runs with them', async () => {
    const engine = open();
    const events = watch(engine);
    const { adapter, calls, end } = recorder({ steer: true, attachments: { images: true, steer: false } });
    engine.addAgent({ name: 'a', adapter });
    const image = engine.addAttachment({ name: 'cat.png', mimeType: 'image/png', data: PNG });
    const running = engine.ask(USER, 'a', 'hang');
    await tick();
    const { delivery } = await engine.dispatch('a', 'look', { mode: 'steer', attachments: [image.id] });
    expect(delivery).toBe('queued');
    // Without attachments, the same steer goes in.
    const plain = engine.dispatch('a', 'plain', { mode: 'steer' });
    await tick();
    end();
    await running;
    expect((await plain).delivery).toBe('steered');
    await waitFor(() => turnsEnded(events).length === 2);
    expect(calls.map((call) => [call.kind, call.prompt.split('\n').at(-1)])).toEqual([
      ['turn', 'hang'],
      ['steer', 'plain'],
      ['turn', 'look'],
    ]);
    expect(calls[2]!.attachments).toEqual([{ ...image, path: expect.any(String) }]);
    expect(messagesOf(events, 'look').at(-1)).toMatchObject({ status: 'started', attachments: [{ ...image, delivery: 'inline' }] });
    expect(messagesOf(events, 'look').at(-1)!.steered).toBeUndefined();
  });

  test('refused, it goes back to the queue with them and runs once, with them', async () => {
    const engine = open();
    const events = watch(engine);
    const { adapter, calls, end } = recorder(IMAGES_AND_PDF, () => false);
    engine.addAgent({ name: 'a', adapter });
    const image = engine.addAttachment({ name: 'cat.png', mimeType: 'image/png', data: PNG });
    const running = engine.ask(USER, 'a', 'hang');
    await tick();
    const { delivery } = await engine.dispatch('a', 'look', { mode: 'steer', attachments: [image.id] });
    expect(delivery).toBe('queued');
    // While it waits, it says nothing of how its attachments went: they did not.
    expect(messagesOf(events, 'look').at(-1)).toMatchObject({ status: 'queued', attachments: [image] });
    expect(messagesOf(events, 'look').at(-1)!.attachments![0]!.delivery).toBeUndefined();
    end();
    await running;
    await waitFor(() => turnsEnded(events).length === 2);
    expect(calls.map((call) => [call.kind, call.prompt.split('\n').at(-1)])).toEqual([
      ['turn', 'hang'],
      ['steer', 'look'],
      ['turn', 'look'],
    ]);
    expect(calls[2]!.contents).toEqual([Buffer.from(PNG).toString('hex')]);
    expect(messagesOf(events, 'look').at(-1)).toMatchObject({ status: 'started', attachments: [{ ...image, delivery: 'inline' }] });
  });

  test('handed over and its agent removed before the adapter said, it is dropped with the removal, and keeps them', async () => {
    const engine = open();
    const events = watch(engine);
    let answer!: (taken: boolean) => void;
    const { adapter } = recorder(IMAGES_AND_PDF, () => new Promise<boolean>((res) => (answer = res)));
    engine.addAgent({ name: 'a', adapter });
    const image = engine.addAttachment({ name: 'cat.png', mimeType: 'image/png', data: PNG });
    const running = engine.ask(USER, 'a', 'hang').catch((error: Error) => error.message);
    await tick();
    const steered = engine.dispatch('a', 'look', { mode: 'steer', attachments: [image.id] });
    await tick();
    // The removal ends what was on its way into the turn in its own write (task 15), and answers dispatch.
    engine.removeAgent('a');
    expect(await steered).toMatchObject({ delivery: 'queued', message: { status: 'dropped', reason: 'agent removed' } });
    await running;
    const before = messagesOf(events, 'look').length;
    answer(true);
    await tick();
    expect(messagesOf(events, 'look')).toHaveLength(before);
    expect(messagesOf(events, 'look').at(-1)).toMatchObject({ status: 'dropped', attachments: [image] });
    // Still there for a client to show.
    expect(engine.readAttachment(image.id).data).toEqual(PNG);
  });

  test('cancelled, moved or edited in the queue, it keeps them', async () => {
    const engine = open();
    const events = watch(engine);
    const { adapter, end } = recorder();
    engine.addAgent({ name: 'a', adapter });
    const one = engine.addAttachment({ name: '1.txt', mimeType: 'text/plain', data: bytes('1') });
    const two = engine.addAttachment({ name: '2.txt', mimeType: 'text/plain', data: bytes('2') });
    const running = engine.ask(USER, 'a', 'hang');
    await tick();
    const first = engine.submit('a', 'first', 'ask', 'queue', [one.id]);
    const second = engine.submit('a', 'second', 'send', 'queue', [two.id]);
    expect(engine.moveMessage(second.id, first.id)).toBe(true);
    expect(engine.editMessage(second.id, 'second, edited')).toBe(true);
    expect(engine.cancelMessage(first.id)).toBe(true);
    await tick();
    expect(messagesOf(events, 'second, edited').at(-1)!.attachments).toEqual([two]);
    expect(messagesOf(events, 'first').at(-1)).toMatchObject({ status: 'cancelled', attachments: [one] });
    // A cancelled message still has them: they stay as long as it does.
    expect(engine.readAttachment(one.id).data).toEqual(bytes('1'));
    end();
    await running;
  });

  test('a session that finds its CLI takes less sends the rest as paths; a correction never adds', async () => {
    const engine = open();
    const events = watch(engine);
    let correct: SessionInput['onCapabilities'];
    const { adapter, calls } = recorder({ attachments: { images: true, files: ['application/pdf'], steer: true } });
    const opening = adapter.open.bind(adapter);
    adapter.open = (input) => {
      correct = input.onCapabilities;
      return opening(input);
    };
    engine.addAgent({ name: 'a', adapter });
    await engine.ask(USER, 'a', 'open');
    correct!({ attachments: { images: false, files: ['application/pdf', 'text/plain'], steer: true } });
    await tick();
    expect(engine.agentRecord('a')!.capabilities!.attachments).toEqual({ images: false, files: ['application/pdf'], steer: true });
    const image = engine.addAttachment({ name: 'cat.png', mimeType: 'image/png', data: PNG });
    await engine.ask(USER, 'a', 'look', 'queue', { attachments: [image.id] });
    expect(calls.at(-1)!.attachments).toBeUndefined();
    expect(messagesOf(events, 'look').at(-1)!.attachments).toEqual([{ ...image, delivery: 'path' }]);
  });
});

describe('attachments nobody used', () => {
  test('go after an hour; used ones stay', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const workDir = tempDir();
    const engine = open({ workDir });
    const { adapter } = recorder();
    engine.addAgent({ name: 'a', adapter });
    const unused = engine.addAttachment({ name: 'u.txt', mimeType: 'text/plain', data: bytes('u') });
    const used = engine.addAttachment({ name: 'v.txt', mimeType: 'text/plain', data: bytes('v') });
    const path = pathOf(workDir, unused.id);
    vi.advanceTimersByTime(59 * 60_000);
    // Used just before the hour is up: the clean-up does not take it.
    engine.submit('a', 'x', 'send', 'queue', [used.id]);
    expect(existsSync(path)).toBe(true);
    vi.advanceTimersByTime(60_001);
    expect(existsSync(path)).toBe(false);
    expect(() => engine.readAttachment(unused.id)).toThrow(/unknown attachment/);
    expect(() => engine.submit('a', 'y', 'send', 'queue', [unused.id])).toThrow(/unknown attachment/);
    vi.advanceTimersByTime(10 * 60 * 60_000);
    expect(engine.readAttachment(used.id).data).toEqual(bytes('v'));
    expect(stored(workDir)).toHaveLength(1);
  });

  test('nothing runs after stop(); a state in memory takes its attachments with it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const workDir = tempDir();
    const engine = open({ workDir });
    const kept = engine.addAttachment({ name: 'u.txt', mimeType: 'text/plain', data: bytes('u') });
    expect(stored(workDir)).toHaveLength(1);
    await engine.stop();
    expect(stored(workDir)).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    expect(() => engine.addAttachment({ name: 'x', mimeType: 'text/plain', data: bytes('x') })).toThrow(/stopped/);
    expect(() => engine.readAttachment(kept.id)).toThrow(/stopped/);
  });

  test('a stored state keeps them across a stop: the used ones for good, the unused ones until their hour is over', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const workDir = tempDir();
    const dbPath = join(tempDir(), 'state.db');
    const first = open({ workDir, dbPath });
    first.addAgent({ name: 'a', adapter: recorder().adapter });
    const used = first.addAttachment({ name: 'v.txt', mimeType: 'text/plain', data: bytes('v') });
    const unused = first.addAttachment({ name: 'u.png', mimeType: 'image/png', data: PNG });
    expect(await first.ask(USER, 'a', 'x', 'queue', { attachments: [used.id] })).toBe('x');
    await first.stop();
    expect(stored(workDir)).toHaveLength(2);

    const second = open({ workDir, dbPath });
    expect(second.readAttachment(unused.id).data).toEqual(PNG);
    await second.stop();
    vi.setSystemTime(Date.now() + 61 * 60_000);
    const third = open({ workDir, dbPath });
    expect(stored(workDir)).toHaveLength(1);
    expect(third.readAttachment(used.id)).toEqual({ attachment: used, data: bytes('v') });
    expect(() => third.readAttachment(unused.id)).toThrow(/unknown attachment/);
    // A used one can go with another message.
    third.addAgent({ name: 'a', adapter: recorder().adapter });
    expect(await third.ask(USER, 'a', 'again', 'queue', { attachments: [used.id] })).toBe('again');
  });

  test("two states in one working folder never touch each other's attachments", async () => {
    const workDir = tempDir();
    const one = open({ workDir, dbPath: join(tempDir(), 'one.db') });
    const kept = one.addAttachment({ name: 'a.txt', mimeType: 'text/plain', data: bytes('a') });
    const memory = open({ workDir });
    memory.addAttachment({ name: 'b.txt', mimeType: 'text/plain', data: bytes('b') });
    const other = open({ workDir, dbPath: join(tempDir(), 'two.db') });
    other.addAttachment({ name: 'c.txt', mimeType: 'text/plain', data: bytes('c') });
    await memory.stop();
    expect(one.readAttachment(kept.id).data).toEqual(bytes('a'));
    expect(stored(workDir)).toHaveLength(2);
  });
});

describe('attachments and the state file', () => {
  test('a crash keeps those of every message: the queued one comes back dropped, still with its attachment', async () => {
    const workDir = tempDir();
    const dbPath = join(tempDir(), 'state.db');
    const child = spawn(process.execPath, [fixture('attach-crash.ts'), dbPath, workDir], { stdio: ['ignore', 'pipe', 'inherit'] });
    const ids = await new Promise<{ running: string; queued: string; unused: string }>((ready, failed) => {
      child.stdout.on('data', (chunk: Buffer) => {
        const line = /ready (.*)/.exec(String(chunk));
        if (line) ready(JSON.parse(line[1]!));
      });
      child.on('exit', (code) => failed(new Error(`the run ended by itself with code ${code}`)));
    });
    child.removeAllListeners('exit');
    const exited = new Promise((res) => child.on('exit', res));
    child.kill('SIGKILL');
    await exited;
    expect(stored(workDir)).toHaveLength(3);

    const engine = open({ workDir, dbPath });
    expect(engine.recovered.messages).toEqual([
      expect.objectContaining({ text: 'later', status: 'dropped', attachments: [expect.objectContaining({ id: ids.queued, name: 'queued.txt' })] }),
    ]);
    expect(engine.recovered.turns).toHaveLength(1);
    expect(engine.readAttachment(ids.queued).data).toEqual(bytes('later'));
    expect(engine.readAttachment(ids.running).attachment).toMatchObject({ kind: 'image', name: 'running.png' });
    // Not used, and its hour is not over: it is still pending, in the state, and can still be sent.
    expect(engine.readAttachment(ids.unused).data).toEqual(bytes('never'));
    expect(stored(workDir)).toHaveLength(3);
    // The message that ran says how its attachment went.
    const ran = engine.snapshot().messages.find((message) => message.text === 'hang')!;
    expect(ran.attachments).toEqual([expect.objectContaining({ id: ids.running, delivery: 'path' })]);
  });

  test('a write that fails leaves no message pointing at nothing, and the start after its hour takes the file', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const workDir = tempDir();
    const dbPath = join(tempDir(), 'state.db');
    const engine = open({ workDir, dbPath });
    engine.addAgent({ name: 'a', adapter: recorder().adapter });
    const file = engine.addAttachment({ name: 'a.txt', mimeType: 'text/plain', data: bytes('a') });
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TRIGGER fail_writes BEFORE INSERT ON records WHEN NEW.type = 'message' BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    db.close();
    await expect(engine.ask(USER, 'a', 'x', 'queue', { attachments: [file.id] })).rejects.toThrow();
    await engine.stop();
    expect(engine.failure).toBeInstanceOf(StateFailure);
    const again = new DatabaseSync(dbPath);
    again.exec('DROP TRIGGER fail_writes');
    expect(again.prepare("SELECT COUNT(*) AS n FROM records WHERE type = 'message'").get()!.n).toBe(0);
    again.close();
    expect(stored(workDir)).toHaveLength(1);
    // It is still pending in the state: the message that would have used it was never stored.
    vi.setSystemTime(Date.now() + 61 * 60_000);
    open({ workDir, dbPath });
    expect(stored(workDir)).toEqual([]);
  });

  test('a file whose state id is not one the engine makes gets a new one', async () => {
    const dbPath = join(tempDir(), 'state.db');
    const workDir = tempDir();
    await open({ dbPath, workDir }).stop();
    const db = new DatabaseSync(dbPath);
    db.prepare("UPDATE meta SET value = '../../outside' WHERE key = 'state_id'").run();
    db.close();
    const engine = open({ dbPath, workDir });
    engine.addAttachment({ name: 'a.txt', mimeType: 'text/plain', data: bytes('a') });
    const [path] = stored(workDir);
    expect(dirname(dirname(path!))).toBe(join(workDir, 'attachments'));
    expect(statSync(path!).size).toBe(1);
  });
});

describe('what the review of task 11 found', () => {
  test('1. the clean-up of a copy of the state leaves the files of the original alone', async () => {
    const workDir = tempDir();
    const dbPath = join(tempDir(), 'state.db');
    const copy = join(tempDir(), 'copy.db');
    const first = open({ workDir, dbPath });
    await first.stop();
    copyFileSync(dbPath, copy);
    const original = open({ workDir, dbPath });
    original.addAgent({ name: 'a', adapter: recorder().adapter });
    const image = original.addAttachment({ name: 'cat.png', mimeType: 'image/png', data: PNG });
    expect(await original.ask(USER, 'a', 'x', 'queue', { attachments: [image.id] })).toBe('x');
    const pending = original.addAttachment({ name: 'later.txt', mimeType: 'text/plain', data: bytes('later') });
    // The copy shares the folder (same state id) and knows neither file.
    open({ workDir, dbPath: copy });
    expect(original.readAttachment(image.id).data).toEqual(PNG);
    expect(original.readAttachment(pending.id).data).toEqual(bytes('later'));
  });

  test('1. an unused attachment is in the state: it outlives a restart within the hour, and the start after it removes it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const workDir = tempDir();
    const dbPath = join(tempDir(), 'state.db');
    const first = open({ workDir, dbPath });
    const kept = first.addAttachment({ name: 'k.txt', mimeType: 'text/plain', data: bytes('k') });
    await first.stop();
    // A file of the folder that no record of this state knows stays where it is.
    const stranger = join(dirname(stored(workDir)[0]!), `${'f'.repeat(32)}.txt`);
    writeFileSync(stranger, 'not mine');

    vi.advanceTimersByTime(30 * 60_000);
    const second = open({ workDir, dbPath });
    second.addAgent({ name: 'a', adapter: recorder().adapter });
    expect(second.readAttachment(kept.id).data).toEqual(bytes('k'));
    // What is left of its hour still runs.
    vi.advanceTimersByTime(31 * 60_000);
    expect(() => second.readAttachment(kept.id)).toThrow(/unknown attachment/);
    const again = second.addAttachment({ name: 'g.txt', mimeType: 'text/plain', data: bytes('g') });
    await second.stop();

    vi.advanceTimersByTime(2 * 60 * 60_000);
    open({ workDir, dbPath });
    expect(stored(workDir)).toEqual([stranger]);
    expect(existsSync(join(dirname(stranger), `${again.id}.txt`))).toBe(false);
    const db = new DatabaseSync(dbPath);
    expect(db.prepare("SELECT COUNT(*) AS n FROM records WHERE type = 'pending_attachment'").get()!.n).toBe(0);
    db.close();
  });

  test('1. a used attachment stops being pending in the same write as its message', async () => {
    const workDir = tempDir();
    const dbPath = join(tempDir(), 'state.db');
    const engine = open({ workDir, dbPath });
    engine.addAgent({ name: 'a', adapter: recorder().adapter });
    const file = engine.addAttachment({ name: 'a.txt', mimeType: 'text/plain', data: bytes('a') });
    const pending = () => {
      const db = new DatabaseSync(dbPath);
      const rows = db.prepare("SELECT id FROM records WHERE type = 'pending_attachment'").all().map((row) => row.id);
      db.close();
      return rows;
    };
    expect(pending()).toEqual([file.id]);
    engine.submit('a', 'x', 'send', 'queue', [file.id]);
    expect(pending()).toEqual([]);
    // Neither in the snapshot nor in the log: it is not a record of the contract.
    expect(Object.keys(engine.snapshot())).not.toContain('pendingAttachments');
    expect(engine.eventsAfter(0)!.map((event) => event.type)).not.toContain('pending_attachment');
  });

  /** An adapter whose sessions say they exited only when told; a test reopens them by changing the instructions. */
  function waiting(capabilities: AdapterCapabilities = {}) {
    const calls: Array<TurnAttachment[] | undefined> = [];
    const exits: Array<() => void> = [];
    const adapter: AgentAdapter = {
      kind: 'fake',
      capabilities,
      open: () => {
        let exit!: () => void;
        const exited = new Promise<void>((res) => (exit = res));
        exits.push(exit);
        return {
          alive: true,
          exited,
          async runTurn(prompt, _onEvent, attachments) {
            calls.push(attachments);
            return { text: prompt.split('\n').at(-1)!, isError: false };
          },
          interrupt() {},
          close() {},
        };
      },
    };
    return { adapter, calls, exits };
  }

  test('2. an attachment deleted while the turn waits for the earlier process never reaches the adapter', async () => {
    const workDir = tempDir();
    const engine = open({ workDir });
    const events = watch(engine);
    const { adapter, calls, exits } = waiting({ attachments: { images: true } });
    engine.addAgent({ name: 'a', adapter });
    engine.addAgent({ name: 'b', adapter: recorder().adapter });
    await engine.ask(USER, 'a', 'first');
    // New instructions: the turn closes the session and waits for its process before it opens another.
    engine.setPeers('a', []);
    const image = engine.addAttachment({ name: 'cat.png', mimeType: 'image/png', data: PNG });
    const later = engine.ask(USER, 'a', 'look', 'queue', { attachments: [image.id] });
    await waitFor(() => turnsStarted(events).length === 2);
    rmSync(pathOf(workDir, image.id));
    exits[0]!();
    await expect(later).rejects.toThrow(/content of attachment "cat.png" .* is gone/);
    expect(calls).toHaveLength(1);
    // It says nothing of a delivery that did not happen.
    expect(messagesOf(events, 'look').at(-1)!.attachments![0]!.delivery).toBeUndefined();
    // The session opened since has a process too: gone, so that the stop does not wait for it.
    for (const exit of exits) exit();
  });

  test('3. inline or path is decided with what the session found as it opened', async () => {
    const engine = open();
    const events = watch(engine);
    const { adapter, calls } = recorder({ attachments: { images: true } });
    const opening = adapter.open.bind(adapter);
    adapter.open = (input) => {
      input.onCapabilities?.({ attachments: { images: false } });
      return opening(input);
    };
    engine.addAgent({ name: 'a', adapter });
    const image = engine.addAttachment({ name: 'cat.png', mimeType: 'image/png', data: PNG });
    await engine.ask(USER, 'a', 'look', 'queue', { attachments: [image.id] });
    expect(calls[0]!.attachments).toBeUndefined();
    expect(calls[0]!.prompt).toContain(`${image.id}.png`);
    expect(messagesOf(events, 'look').at(-1)!.attachments).toEqual([{ ...image, delivery: 'path' }]);
  });

  test('5. a file changed from outside is neither read past its size nor delivered', async () => {
    const workDir = tempDir();
    const engine = open({ workDir });
    const events = watch(engine);
    const { adapter, calls } = recorder({ attachments: { images: true } });
    engine.addAgent({ name: 'a', adapter });
    const grown = engine.addAttachment({ name: 'g.txt', mimeType: 'text/plain', data: bytes('12345678') });
    appendFileSync(pathOf(workDir, grown.id), 'x'.repeat(120));
    expect(() => engine.readAttachment(grown.id)).toThrow(/attachment "g.txt" .* changed: it has 128 bytes, not 8/);
    await expect(engine.ask(USER, 'a', 'x', 'queue', { attachments: [grown.id] })).rejects.toThrow(/changed/);

    const image = engine.addAttachment({ name: 'cat.png', mimeType: 'image/png', data: PNG });
    const running = engine.ask(USER, 'a', 'hang');
    await tick();
    const later = engine.ask(USER, 'a', 'look', 'queue', { attachments: [image.id] });
    const path = pathOf(workDir, image.id);
    rmSync(path);
    mkdirSync(path);
    calls.length = 0;
    engine.interrupt('a');
    await running.catch(() => {});
    await expect(later).rejects.toThrow(/attachment "cat.png" .* is not a file/);
    expect(calls).toEqual([]);
    expect(turnsEnded(events).at(-1)).toMatchObject({ status: 'failed', failure: { kind: 'unknown' } });
  });

  test('7. a steer taken in and its item are stored in one write', async () => {
    const dbPath = join(tempDir(), 'state.db');
    let emit!: (event: { type: 'steered'; id: string }) => void;
    const adapter: AgentAdapter = {
      kind: 'fake',
      capabilities: { steer: true },
      open: () => ({
        alive: true,
        runTurn: (_prompt, onEvent) => {
          emit = onEvent;
          return new Promise<TurnResult>(() => {});
        },
        async steer(_text, id) {
          emit({ type: 'steered', id });
          return true;
        },
        interrupt() {},
        close() {},
      }),
    };
    const engine = open({ workDir: tempDir(), dbPath });
    engine.addAgent({ name: 'a', adapter });
    void engine.ask(USER, 'a', 'hang').catch(() => {});
    await tick();
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TRIGGER fail_writes BEFORE INSERT ON records WHEN NEW.type = 'item' BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    db.close();
    await engine.dispatch('a', 'look', { mode: 'steer' }).catch(() => {});
    await engine.stop();
    expect(engine.failure).toBeInstanceOf(StateFailure);
    const after = new DatabaseSync(dbPath);
    const look = after
      .prepare("SELECT data FROM records WHERE type = 'message'")
      .all()
      .map((row) => JSON.parse(row.data as string) as MessageRecord)
      .find((message) => message.text === 'look')!;
    after.close();
    expect(look.steered).toBeUndefined();
    expect(look.status).toBe('queued');
  });
});

describe('what the second review of task 11 found', () => {
  const pendingIn = (dbPath: string) => {
    const db = new DatabaseSync(dbPath);
    const rows = db.prepare("SELECT id FROM records WHERE type = 'pending_attachment'").all().map((row) => row.id);
    db.close();
    return rows;
  };
  /** Puts a folder with a file in it where the file of an attachment was. */
  const replaceWithFolder = (path: string) => {
    rmSync(path);
    mkdirSync(path);
    writeFileSync(join(path, 'inner.txt'), 'not the engine’s');
  };

  test('1. the clean-up at the start deletes no folder in the place of a pending attachment, only its record', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const workDir = tempDir();
    const dbPath = join(tempDir(), 'state.db');
    const first = open({ workDir, dbPath });
    const file = first.addAttachment({ name: 'a.txt', mimeType: 'text/plain', data: bytes('a') });
    const path = pathOf(workDir, file.id);
    await first.stop();
    replaceWithFolder(path);
    vi.setSystemTime(Date.now() + 61 * 60_000);
    open({ workDir, dbPath });
    expect(readFileSync(join(path, 'inner.txt'), 'utf8')).toBe('not the engine’s');
    expect(pendingIn(dbPath)).toEqual([]);
  });

  test('1. nor does the clean-up of the hour', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const workDir = tempDir();
    const dbPath = join(tempDir(), 'state.db');
    const engine = open({ workDir, dbPath });
    const file = engine.addAttachment({ name: 'a.txt', mimeType: 'text/plain', data: bytes('a') });
    const path = pathOf(workDir, file.id);
    replaceWithFolder(path);
    vi.advanceTimersByTime(61 * 60_000);
    expect(readFileSync(join(path, 'inner.txt'), 'utf8')).toBe('not the engine’s');
    expect(() => engine.readAttachment(file.id)).toThrow(/unknown attachment/);
    expect(pendingIn(dbPath)).toEqual([]);
  });

  test('1. a state in memory deletes at its stop only the files it made, and its folder only if that left it empty', async () => {
    const workDir = tempDir();
    const keeps = open({ workDir });
    const mine = keeps.addAttachment({ name: 'a.txt', mimeType: 'text/plain', data: bytes('a') });
    const mineAt = pathOf(workDir, mine.id);
    const folder = dirname(mineAt);
    const stranger = join(folder, 'stranger.txt');
    writeFileSync(stranger, 'not the engine’s');
    // And a folder in the place of a file of its own.
    const other = keeps.addAttachment({ name: 'b.txt', mimeType: 'text/plain', data: bytes('b') });
    const swapped = pathOf(workDir, other.id);
    replaceWithFolder(swapped);
    await keeps.stop();
    expect(existsSync(mineAt)).toBe(false);
    expect(readFileSync(stranger, 'utf8')).toBe('not the engine’s');
    expect(readFileSync(join(swapped, 'inner.txt'), 'utf8')).toBe('not the engine’s');

    const alone = tempDir();
    const empties = open({ workDir: alone });
    const only = empties.addAttachment({ name: 'c.txt', mimeType: 'text/plain', data: bytes('c') });
    const onlyFolder = dirname(pathOf(alone, only.id));
    await empties.stop();
    expect(existsSync(onlyFolder)).toBe(false);
  });

  test('3. what is added and not used yet has a ceiling, in count and in bytes', () => {
    const engine = open({ attachments: { maxPending: 2, maxPendingBytes: 10 } });
    engine.addAgent({ name: 'a', adapter: recorder().adapter });
    const one = engine.addAttachment({ name: '1', mimeType: 'text/plain', data: bytes('1234') });
    engine.addAttachment({ name: '2', mimeType: 'text/plain', data: bytes('5') });
    expect(() => engine.addAttachment({ name: '3', mimeType: 'text/plain', data: bytes('6') })).toThrow(
      /already 2 attachments no message used \(at most 2\)/,
    );
    // A message uses one: it no longer counts. One byte is left pending.
    engine.submit('a', 'x', 'send', 'queue', [one.id]);
    expect(() => engine.addAttachment({ name: '3', mimeType: 'text/plain', data: bytes('1234567890') })).toThrow(
      /would have 11 bytes \(at most 10\)/,
    );
    expect(engine.addAttachment({ name: '3', mimeType: 'text/plain', data: bytes('123456789') }).size).toBe(9);
  });

  test('3. a refusal never repeats a long value of the client', async () => {
    const engine = open();
    // Not a name an agent may have, either.
    const long = 'x y'.repeat(22 * 1024);
    const short = (run: () => unknown) => {
      try {
        run();
      } catch (error) {
        return (error as Error).message.length;
      }
      throw new Error('it did not throw');
    };
    expect(short(() => engine.submit(long, 'hi'))).toBeLessThan(300);
    expect(short(() => engine.addAttachment({ name: 'a', mimeType: long, data: bytes('a') }))).toBeLessThan(300);
    expect(short(() => engine.addAgent({ name: long, adapter: recorder().adapter }))).toBeLessThan(300);
    expect(short(() => engine.switchSession(long, 's'))).toBeLessThan(300);
    // Nor does what it stores of the refused message.
    const rejected = engine.snapshot().messages.find((message) => message.status === 'rejected')!;
    expect(rejected.reason!.length).toBeLessThan(300);
  });
});
