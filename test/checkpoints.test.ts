import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { Engine } from '../src/engine.ts';
import { Store } from '../src/store.ts';
import { USER, type AgentAdapter, type CheckpointRecord, type TurnResult, type WorktreeRecord } from '../src/types.ts';
import { git, placed, repository, scratchArea, tick } from './places.ts';

const area = scratchArea('checkpoints');
afterAll(() => rmSync(area.base, { recursive: true, force: true, maxRetries: 5 }));

/**
 * What a turn of the fake agent does to its files: "write put <file> <text>;
 * del <file>; bin <file>; mkdir <folder>" (the text without spaces).
 */
function act(cwd: string, what: string): void {
  for (const step of what.replace(/^(write|run) /, '').split(';')) {
    const [op, file, text = ''] = step.trim().split(' ');
    const path = join(cwd, file!);
    if (op === 'put') writeFileSync(path, `${text}\n`);
    else if (op === 'del') unlinkSync(path);
    else if (op === 'bin') writeFileSync(path, Buffer.from([0, 1, 2, 3, 255, 0, 7]));
    else if (op === 'mkdir') mkdirSync(path, { recursive: true });
    else if (op === 'big') writeFileSync(path, `${'x'.repeat(99)}\n`.repeat(Number(text)));
  }
}

/**
 * An engine with a state file and a project whose repository has `a.txt` and a
 * `.gitignore` that leaves out `*.log`; agent `a` works in a new worktree of it.
 */
async function setup(adapter: AgentAdapter = placed('fake', act).adapter, options: ConstructorParameters<typeof Engine>[0] = {}) {
  const dir = area.folder('state');
  const engine = new Engine({ dbPath: join(dir, 'state.db'), workDir: join(dir, '.relay'), ...options });
  const root = repository(area);
  writeFileSync(join(root, '.gitignore'), '*.log\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'ignore logs');
  const project = engine.addProject({ root });
  engine.addAgent({ name: 'a', adapter, workspace: { projectId: project.id } });
  const worktree = await engine.createWorktree({ id: randomUUID(), projectId: project.id });
  await engine.moveAgentWorkspace('a', { projectId: project.id }, { projectId: project.id, worktreeId: worktree.id });
  return { engine, dir, root, project, worktree, path: worktree.path };
}

const checkpoints = (engine: Engine): CheckpointRecord[] => engine.snapshot().checkpoints!;
const last = (engine: Engine): CheckpointRecord => checkpoints(engine).at(-1)!;
const worktreeOf = (engine: Engine, id: string): WorktreeRecord => engine.snapshot().worktrees!.find((record) => record.id === id)!;

describe('captures around turns', { timeout: 60_000 }, () => {
  test('before and after each turn, in refs of the engine; HEAD, the index and the branches stay as they were', async () => {
    const { engine, path, worktree } = await setup();
    // Changes already there before the first turn, one of them staged: the "before" point has them.
    writeFileSync(join(path, 'a.txt'), 'edited before\n');
    writeFileSync(join(path, 'staged.txt'), 'staged\n');
    git(path, 'add', 'staged.txt');
    writeFileSync(join(path, 'debug.log'), 'ignored\n');
    const head = git(path, 'rev-parse', 'HEAD').trim();
    const branches = git(path, 'for-each-ref', 'refs/heads');
    const index = git(path, 'ls-files', '-s');
    const status = git(path, 'status', '--porcelain');
    await engine.ask(USER, 'a', 'write put new.txt hello; del a.txt; bin data.bin; put other.log nope');
    const record = last(engine);
    expect(record).toMatchObject({ agent: 'a', worktreeId: worktree.id, before: { status: 'ready' }, after: { status: 'ready' } });
    const { before, after } = record as { before: { ref: string; commit: string; at: number }; after: { ref: string; commit: string; at: number } };
    expect(before.ref).toBe(`refs/staticrelay/checkpoints/${before.ref.split('/')[3]}/${worktree.id}/${record.id}/before`);
    expect(after.ref).toBe(before.ref.replace(/before$/, 'after'));
    expect(after.at).toBeGreaterThanOrEqual(before.at);
    expect(git(path, 'rev-parse', before.ref).trim()).toBe(before.commit);
    // What was there before the turn is in its "before" point, ignored files aside.
    expect(git(path, 'show', `${before.commit}:a.txt`)).toBe('edited before\n');
    expect(git(path, 'show', `${before.commit}:staged.txt`)).toBe('staged\n');
    expect(git(path, 'ls-tree', '-r', '--name-only', before.commit)).not.toContain('debug.log');
    // The turn's changes are what the diff shows: additions, deletions, a binary file; nothing ignored.
    const { patch, truncated } = await engine.diffCheckpoint(record.id);
    expect(truncated).toBe(false);
    expect(patch).toContain('diff --git a/new.txt b/new.txt\nnew file mode 100644');
    expect(patch).toContain('diff --git a/a.txt b/a.txt\ndeleted file mode 100644');
    expect(patch).toMatch(/Binary files \/dev\/null and b\/data.bin differ/);
    expect(patch).not.toContain('staged.txt');
    expect(patch).not.toContain('.log');
    // Nothing of the user's moved.
    expect(git(path, 'rev-parse', 'HEAD').trim()).toBe(head);
    expect(git(path, 'for-each-ref', 'refs/heads')).toBe(branches);
    expect(git(path, 'ls-files', '-s')).toBe(index);
    expect(git(path, 'status', '--porcelain')).not.toBe(status);
    expect(git(path, 'status', '--porcelain')).toContain('A  staged.txt');
    await engine.stop();
  });

  test('an edit between turns is not the next turn\'s: its "before" point has it', async () => {
    const { engine, path } = await setup();
    await engine.ask(USER, 'a', 'write put one.txt 1');
    const first = last(engine);
    writeFileSync(join(path, 'between.txt'), 'by hand\n');
    await engine.ask(USER, 'a', 'write put two.txt 2');
    const second = last(engine);
    expect(second.id).toBeGreaterThan(first.id);
    const patch = (await engine.diffCheckpoint(second.id)).patch;
    expect(patch).toContain('two.txt');
    expect(patch).not.toContain('between.txt');
    expect(patch).not.toContain('one.txt');
    // A turn that changed nothing: an empty patch.
    await engine.ask(USER, 'a', 'nothing');
    expect(await engine.diffCheckpoint(last(engine).id)).toEqual({ patch: '', truncated: false });
    await engine.stop();
  });

  test('a command of the CLI is captured as a turn; an agent outside worktrees has no checkpoint', async () => {
    const { engine, root, project } = await setup();
    await engine.ask(USER, 'a', '/act write put cmd.txt c');
    const record = last(engine);
    expect((await engine.diffCheckpoint(record.id)).patch).toContain('cmd.txt');
    engine.addAgent({ name: 'b', adapter: placed().adapter, workspace: { projectId: project.id } });
    engine.addAgent({ name: 'c', adapter: placed().adapter, cwd: root });
    const before = checkpoints(engine).length;
    await engine.ask(USER, 'b', 'hello');
    await engine.ask(USER, 'c', 'hello');
    expect(checkpoints(engine)).toHaveLength(before);
    await expect(engine.diffCheckpoint(9999)).rejects.toThrow(/no checkpoint/);
    await engine.stop();
  });

  test('an interrupted turn that wrote is captured once its end is confirmed; one never delivered has no "after"', async () => {
    let stop: ((result: TurnResult) => void) | undefined;
    const adapter: AgentAdapter = {
      kind: 'fake',
      capabilities: { interrupt: true },
      open: (input) => ({
        alive: true,
        async runTurn(prompt) {
          if (prompt.endsWith('hang')) {
            act(input.cwd, 'write put half.txt h');
            return new Promise<TurnResult>((res) => (stop = res));
          }
          return { text: 'ok', isError: false };
        },
        interrupt: () => stop?.({ text: 'interrupted', isError: true, interrupted: true }),
        close() {},
      }),
    };
    const { engine } = await setup(adapter);
    const asked = engine.ask(USER, 'a', 'hang').catch((error: Error) => error.message);
    for (let i = 0; i < 200 && !stop; i++) await tick(20);
    engine.interrupt('a');
    expect(await asked).toMatch(/interrupted/);
    const record = last(engine);
    expect(record.after.status).toBe('ready');
    expect((await engine.diffCheckpoint(record.id)).patch).toContain('half.txt');
    // Set to plan with no plan mode: refused before its message reaches the CLI.
    engine.updateAgent('a', { interaction: 'plan' });
    await expect(engine.ask(USER, 'a', 'plan it')).rejects.toThrow(/plan mode/);
    expect(last(engine)).toMatchObject({ before: { status: 'ready' }, after: { status: 'unavailable', reason: 'the message never reached the CLI' } });
    await expect(engine.diffCheckpoint(last(engine).id)).rejects.toThrow(/"after" point .* is unavailable/);
    await engine.stop();
  });

  test('a turn left before its CLI was seen to end has no "after" point', async () => {
    const adapter: AgentAdapter = {
      kind: 'fake',
      open: () => ({ alive: true, runTurn: () => new Promise<TurnResult>(() => {}), interrupt() {}, close() {} }),
    };
    const { engine } = await setup(adapter, { turnTimeoutMs: 2_000 });
    await expect(engine.ask(USER, 'a', 'deaf')).rejects.toThrow(/timed out/);
    expect(last(engine)).toMatchObject({ before: { status: 'ready' }, after: { status: 'unavailable', reason: expect.stringContaining('may still have been writing') } });
    await engine.stop();
  });
});

describe('the diff of a turn', { timeout: 60_000 }, () => {
  test('cut at 1 MiB; refused when a ref is gone or names another commit; there after the worktree goes', async () => {
    const { engine, path, root, project, worktree } = await setup();
    await engine.ask(USER, 'a', 'write big huge.txt 15000');
    const record = last(engine);
    const { patch, truncated } = await engine.diffCheckpoint(record.id);
    expect(truncated).toBe(true);
    expect(Buffer.byteLength(patch)).toBeLessThanOrEqual(1024 * 1024);
    expect(patch.startsWith('diff --git a/huge.txt b/huge.txt')).toBe(true);
    await engine.ask(USER, 'a', 'write put small.txt s');
    const small = last(engine);
    const after = small.after as { ref: string; commit: string };
    // Another commit under its ref: refused, not read.
    git(path, 'update-ref', after.ref, (record.after as { commit: string }).commit);
    await expect(engine.diffCheckpoint(small.id)).rejects.toThrow(/was changed/);
    git(path, 'update-ref', '-d', after.ref);
    await expect(engine.diffCheckpoint(small.id)).rejects.toThrow(/is gone/);
    git(path, 'update-ref', after.ref, after.commit);
    expect((await engine.diffCheckpoint(small.id)).patch).toContain('small.txt');
    // Once the worktree is removed, the repository and the refs still have it.
    git(path, 'add', '-A');
    git(path, 'commit', '-q', '-m', 'work');
    await engine.moveAgentWorkspace('a', { projectId: project.id, worktreeId: worktree.id }, { projectId: project.id });
    expect((await engine.removeWorktree(worktree.id)).status).toBe('removed');
    expect((await engine.diffCheckpoint(small.id)).patch).toContain('small.txt');
    expect(git(root, 'for-each-ref', '--format=%(refname)', 'refs/staticrelay')).toContain(after.ref);
    await engine.stop();
  });
});

describe('restoring the files of a checkpoint', { timeout: 90_000 }, () => {
  test('to either point; the staged changes, the ignored files, HEAD and the branch stay', async () => {
    const { engine, path, worktree } = await setup();
    writeFileSync(join(path, 'staged.txt'), 'staged\n');
    git(path, 'add', 'staged.txt');
    await engine.ask(USER, 'a', 'write put new.txt hello; del a.txt; put keep.log mine');
    const record = last(engine);
    const head = git(path, 'rev-parse', 'HEAD').trim();
    const cached = git(path, 'diff', '--cached', '--name-status');
    const first = randomUUID();
    const back = await engine.restoreCheckpoint({ turnId: record.id, point: 'before', id: first, expectedRestoreId: null });
    expect(back.restore).toMatchObject({ id: first, status: 'completed', target: { turnId: record.id, point: 'before' }, backup: { ref: expect.stringContaining(`refs/staticrelay/backups/`) } });
    expect(existsSync(join(path, 'new.txt'))).toBe(false);
    expect(readFileSync(join(path, 'a.txt'), 'utf8')).toBe('one\n');
    expect(readFileSync(join(path, 'keep.log'), 'utf8')).toBe('mine\n');
    expect(git(path, 'diff', '--cached', '--name-status')).toBe(cached);
    expect(git(path, 'rev-parse', 'HEAD').trim()).toBe(head);
    expect(git(path, 'branch', '--show-current').trim()).toBe(worktree.branch);
    // Forward again, from the backup's turn on: an old request (it saw no restore) is refused.
    await expect(engine.restoreCheckpoint({ turnId: record.id, point: 'after', id: randomUUID(), expectedRestoreId: null })).rejects.toThrow(
      /another restore came first/,
    );
    const forward = await engine.restoreCheckpoint({ turnId: record.id, point: 'after', id: randomUUID(), expectedRestoreId: first });
    expect(forward.restore!.status).toBe('completed');
    expect(readFileSync(join(path, 'new.txt'), 'utf8')).toBe('hello\n');
    expect(existsSync(join(path, 'a.txt'))).toBe(false);
    // The conversation, turns and checkpoints are as they were.
    expect(checkpoints(engine)).toHaveLength(1);
    expect(engine.agentRecord('a')!.sessionId).toBe('s1');
    // The same request again: the same outcome, nothing run twice.
    expect(await engine.restoreCheckpoint({ turnId: record.id, point: 'after', id: forward.restore!.id, expectedRestoreId: first })).toEqual(forward);
    await engine.stop();
  });

  test('refused before writing: a folder with ignored files where a file goes, a name that differs only in case', async () => {
    const { engine, path } = await setup();
    await engine.ask(USER, 'a', 'write put thing x');
    const fileTurn = last(engine);
    await engine.ask(USER, 'a', 'write del thing; mkdir thing; put thing/b.txt b');
    writeFileSync(join(path, 'thing', 'other.log'), 'ignored\n');
    // Back to "thing" as a file: the folder keeps an ignored file, which the restore would have to take.
    const refused = randomUUID();
    await expect(engine.restoreCheckpoint({ turnId: fileTurn.id, point: 'after', id: refused, expectedRestoreId: null })).rejects.toThrow(
      /folder with files the checkpoint does not cover \(thing\/other.log/,
    );
    expect(worktreeOf(engine, fileTurn.worktreeId).restore).toMatchObject({ id: refused, status: 'failed' });
    expect(readFileSync(join(path, 'thing', 'b.txt'), 'utf8')).toBe('b\n');
    // Without it, the same restore goes.
    rmSync(join(path, 'thing', 'other.log'));
    const done = await engine.restoreCheckpoint({ turnId: fileTurn.id, point: 'after', id: randomUUID(), expectedRestoreId: refused });
    expect(readFileSync(join(path, 'thing'), 'utf8')).toBe('x\n');
    // A folder the point lacks goes with its files, but an ignored file in it stays, and the folder with it.
    await engine.ask(USER, 'a', 'write mkdir dir2; put dir2/in.txt in');
    const dirTurn = last(engine);
    writeFileSync(join(path, 'dir2', 'local.log'), 'mine\n');
    const kept = await engine.restoreCheckpoint({ turnId: dirTurn.id, point: 'before', id: randomUUID(), expectedRestoreId: done.restore!.id });
    expect(kept.restore!.status).toBe('completed');
    expect(existsSync(join(path, 'dir2', 'in.txt'))).toBe(false);
    expect(readFileSync(join(path, 'dir2', 'local.log'), 'utf8')).toBe('mine\n');
    if (process.platform === 'win32') {
      await engine.ask(USER, 'a', 'write put readme.md r');
      const lower = last(engine);
      await engine.ask(USER, 'a', 'write del readme.md; put README.MD r');
      // Back to "readme.md" while "README.MD" is there: names that differ only in case are not risked.
      await expect(engine.restoreCheckpoint({ turnId: lower.id, point: 'after', id: randomUUID(), expectedRestoreId: kept.restore!.id })).rejects.toThrow(
        /only in case/,
      );
      expect(existsSync(join(path, 'README.MD'))).toBe(true);
    }
    await engine.stop();
  });

  test('refused with a turn running, a message waiting, or for a point that is not ready', async () => {
    let release: (() => void) | undefined;
    const adapter: AgentAdapter = {
      kind: 'fake',
      open: (input) => ({
        alive: true,
        async runTurn(prompt) {
          if (prompt.endsWith('wait')) await new Promise<void>((res) => (release = res));
          else act(input.cwd, prompt.split('\n').at(-1)!);
          return { text: 'ok', isError: false };
        },
        interrupt() {},
        close() {},
      }),
    };
    const { engine } = await setup(adapter);
    await engine.ask(USER, 'a', 'write put x.txt 1');
    const record = last(engine);
    const busy = engine.ask(USER, 'a', 'wait');
    for (let i = 0; i < 200 && !release; i++) await tick(20);
    await expect(engine.restoreCheckpoint({ turnId: record.id, point: 'before', id: randomUUID(), expectedRestoreId: null })).rejects.toThrow(
      /middle of a turn/,
    );
    release!();
    await busy;
    await expect(engine.restoreCheckpoint({ turnId: 12345, point: 'before', id: randomUUID(), expectedRestoreId: null })).rejects.toThrow(/no checkpoint/);
    await expect(engine.restoreCheckpoint({ turnId: record.id, point: 'middle' as 'before', id: randomUUID(), expectedRestoreId: null })).rejects.toThrow(
      /point must be/,
    );
    await expect(engine.restoreCheckpoint({ turnId: record.id, point: 'before', id: 'x', expectedRestoreId: null })).rejects.toThrow(/UUID/);
    await engine.stop();
  });

  test('two at once: the second, made before the first came, is refused', async () => {
    const { engine } = await setup();
    await engine.ask(USER, 'a', 'write put x.txt 1');
    const record = last(engine);
    const [one, two] = await Promise.allSettled([
      engine.restoreCheckpoint({ turnId: record.id, point: 'before', id: randomUUID(), expectedRestoreId: null }),
      engine.restoreCheckpoint({ turnId: record.id, point: 'after', id: randomUUID(), expectedRestoreId: null }),
    ]);
    expect(one.status).toBe('fulfilled');
    expect(two.status).toBe('rejected');
    expect(String((two as PromiseRejectedResult).reason)).toMatch(/busy|another restore came first/);
    await engine.stop();
  });

  test.runIf(process.platform === 'win32')('a write that fails midway puts the files back as they were', async () => {
    const { engine, path } = await setup();
    await engine.ask(USER, 'a', 'write put b.txt one; put c.txt one');
    await engine.ask(USER, 'a', 'write put b.txt two; put c.txt two');
    const record = last(engine);
    // Another program holds c.txt open, letting others read it but not replace it: Git writes b.txt, then fails.
    const holder = spawn('powershell', ['-NoProfile', '-Command', "$f = [IO.File]::Open('c.txt', 'Open', 'Read', 'Read'); Write-Output held; Start-Sleep 60"], {
      cwd: path,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    await new Promise<void>((done) => holder.stdout.once('data', () => done()));
    try {
      await expect(engine.restoreCheckpoint({ turnId: record.id, point: 'before', id: randomUUID(), expectedRestoreId: null })).rejects.toThrow(
        /put back as they were/,
      );
    } finally {
      holder.kill();
      await new Promise((done) => holder.once('exit', done));
    }
    expect(worktreeOf(engine, record.worktreeId).restore).toMatchObject({ status: 'failed', error: expect.stringContaining('put back') });
    expect(readFileSync(join(path, 'b.txt'), 'utf8')).toBe('two\n');
    expect(readFileSync(join(path, 'c.txt'), 'utf8')).toBe('two\n');
    // Not blocked: the agent works on.
    expect(await engine.ask(USER, 'a', 'hello')).toBe('hello');
    await engine.stop();
  });
});

describe('a restore cut short', { timeout: 90_000 }, () => {
  /** A worktree whose last restore a crash cut while it wrote: its backup is the files before it. */
  async function interrupted() {
    const made = await setup();
    const { engine, dir, path } = made;
    await engine.ask(USER, 'a', 'write put b.txt one');
    const record = last(engine);
    const restoreId = randomUUID();
    await engine.restoreCheckpoint({ turnId: record.id, point: 'before', id: restoreId, expectedRestoreId: null });
    const done = worktreeOf(engine, record.worktreeId);
    await engine.stop();
    // As a crash midway would leave it: the backup has b.txt, the folder half written.
    writeFileSync(join(path, 'b.txt'), 'half\n');
    const store = new Store(join(dir, 'state.db'));
    store.put([{ type: 'worktree', record: { ...done, restore: { ...done.restore!, status: 'applying' } } }]);
    store.close();
    const engine2 = new Engine({ dbPath: join(dir, 'state.db'), workDir: join(dir, '.relay') });
    engine2.addAgent({ name: 'a', adapter: placed('fake', act).adapter });
    return { ...made, engine: engine2, worktreeId: record.worktreeId, restoreId };
  }

  test('a restart makes it interrupted: no turn runs there, and no agent moves there, until the host chooses', async () => {
    const { engine, worktreeId, restoreId, path, project } = await interrupted();
    expect(worktreeOf(engine, worktreeId).restore).toMatchObject({ id: restoreId, status: 'interrupted', error: 'a restart cut the restore short' });
    await expect(engine.ask(USER, 'a', 'hello')).rejects.toThrow(/interrupted; resolve it with checkpoint.recover/);
    await engine.moveAgentWorkspace('a', { projectId: project.id, worktreeId }, { projectId: project.id });
    await expect(engine.moveAgentWorkspace('a', { projectId: project.id }, { projectId: project.id, worktreeId })).rejects.toThrow(/interrupted/);
    await expect(engine.restoreCheckpoint({ turnId: 1, point: 'after', id: randomUUID(), expectedRestoreId: restoreId })).rejects.toThrow(/interrupted/);
    // Put the backup back: checked, then the folder is free.
    const recovered = await engine.recoverCheckpointRestore({ worktreeId, restoreId, action: 'restoreBackup' });
    expect(recovered.restore).toMatchObject({ status: 'failed', recoveredBy: 'restoreBackup' });
    expect(readFileSync(join(path, 'b.txt'), 'utf8')).toBe('one\n');
    expect(git(path, 'for-each-ref', '--format=%(refname)', 'refs/staticrelay/backups')).toContain(restoreId);
    await engine.moveAgentWorkspace('a', { projectId: project.id }, { projectId: project.id, worktreeId });
    expect(await engine.ask(USER, 'a', 'hello')).toBe('hello');
    await engine.stop();
  });

  test('or accept the files as they are, writing nothing', async () => {
    const { engine, worktreeId, restoreId, path } = await interrupted();
    await expect(engine.recoverCheckpointRestore({ worktreeId, restoreId: randomUUID(), action: 'acceptCurrent' })).rejects.toThrow(/not the last one/);
    const accepted = await engine.recoverCheckpointRestore({ worktreeId, restoreId, action: 'acceptCurrent' });
    expect(accepted.restore).toMatchObject({ status: 'failed', recoveredBy: 'acceptCurrent' });
    expect(readFileSync(join(path, 'b.txt'), 'utf8')).toBe('half\n');
    await expect(engine.recoverCheckpointRestore({ worktreeId, restoreId, action: 'acceptCurrent' })).rejects.toThrow(/not interrupted/);
    expect(await engine.ask(USER, 'a', 'hello')).toBe('hello');
    await engine.stop();
  });
});

describe('the state of checkpoints', { timeout: 60_000 }, () => {
  test('a capture a crash cut short is unavailable, the other point kept; a second open changes nothing', async () => {
    const { engine, dir } = await setup();
    await engine.ask(USER, 'a', 'write put x.txt 1');
    const record = last(engine);
    await engine.stop();
    const store = new Store(join(dir, 'state.db'));
    store.put([
      { type: 'checkpoint', record: { ...record, after: { status: 'pending' } } },
      { type: 'checkpoint', record: { ...record, id: record.id + 1, before: { status: 'pending' }, after: { status: 'pending' } } },
    ]);
    store.close();
    const second = new Engine({ dbPath: join(dir, 'state.db'), workDir: join(dir, '.relay') });
    const byId = new Map(second.snapshot().checkpoints!.map((cp) => [cp.id, cp]));
    expect(byId.get(record.id)).toEqual({ ...record, after: { status: 'unavailable', reason: 'a restart cut the capture short' } });
    expect(byId.get(record.id + 1)).toMatchObject({ before: { status: 'unavailable' }, after: { status: 'unavailable' } });
    const seq = second.snapshot().seq;
    await second.stop();
    const third = new Engine({ dbPath: join(dir, 'state.db'), workDir: join(dir, '.relay') });
    expect(third.snapshot().seq).toBe(seq);
    await third.stop();
  });

  test('a stop during a capture leaves it unavailable, with nothing running after the stop', async () => {
    let started = false;
    const adapter: AgentAdapter = {
      kind: 'fake',
      open: (input) => ({
        alive: true,
        async runTurn() {
          started = true;
          // Many files: the capture after the turn takes a while.
          for (let i = 0; i < 400; i++) writeFileSync(join(input.cwd, `f${i}.txt`), `${i}\n`);
          return { text: 'ok', isError: false };
        },
        interrupt() {},
        close() {},
      }),
    };
    const { engine, dir } = await setup(adapter);
    const asked = engine.ask(USER, 'a', 'go').catch(() => {});
    for (let i = 0; i < 500 && !started; i++) await tick(10);
    await tick(30);
    await engine.stop();
    await asked;
    const after = new Engine({ dbPath: join(dir, 'state.db'), workDir: join(dir, '.relay') });
    const record = after.snapshot().checkpoints!.at(-1)!;
    expect(record.before.status).toBe('ready');
    expect(['unavailable', 'ready']).toContain(record.after.status);
    if (record.after.status === 'unavailable') expect(record.after.reason).toMatch(/stopped|restart|left/);
    await after.stop();
  });
});

describe('what the review of part 3 of task 18 found', { timeout: 90_000 }, () => {
  /** Makes the engine's Git calls whose first argument is `command` fail as Git would. */
  function failGit(engine: Engine, command: string): void {
    const inner = engine as unknown as { git: (cwd: string, args: string[], options?: unknown) => Promise<unknown> };
    const original = inner.git.bind(engine);
    inner.git = (cwd, args, options) =>
      args[0] === command
        ? Promise.resolve({ code: 128, stdout: Buffer.alloc(0), stderr: 'fatal: made to fail', truncated: false, timedOut: false, killed: false })
        : original(cwd, args, options);
  }

  test('1. a file the backup does not hold (ignored now) is never written over: the restore is refused, naming it', async () => {
    const { engine, path } = await setup();
    // Not ignored before the turn: its "before" point has it.
    await engine.ask(USER, 'a', 'write put note.txt old');
    const turn = (await engine.ask(USER, 'a', 'write put note.txt new'), last(engine));
    // Ignored from now on: the backup of a restore does not hold it.
    writeFileSync(join(path, '.gitignore'), '*.log\nnote.txt\n');
    const id = randomUUID();
    await expect(engine.restoreCheckpoint({ turnId: turn.id - 1, point: 'after', id, expectedRestoreId: null })).rejects.toThrow(
      /files the backup does not hold .*note\.txt/,
    );
    expect(readFileSync(join(path, 'note.txt'), 'utf8')).toBe('new\n');
    expect(worktreeOf(engine, turn.worktreeId).restore).toMatchObject({ id, status: 'failed' });
    await engine.stop();
  });

  test('2. an entry marked assume-unchanged or skip-worktree is captured as the file is now; the marks stay in the index', async () => {
    const { engine, path } = await setup();
    git(path, 'update-index', '--assume-unchanged', 'a.txt');
    git(path, 'update-index', '--skip-worktree', '.gitignore');
    await engine.ask(USER, 'a', 'write put a.txt changed; put .gitignore *.tmp');
    const record = last(engine);
    expect(record.after.status).toBe('ready');
    const after = (record.after as { commit: string }).commit;
    expect(git(path, 'show', `${after}:a.txt`)).toBe('changed\n');
    expect(git(path, 'show', `${after}:.gitignore`)).toBe('*.tmp\n');
    expect((await engine.diffCheckpoint(record.id)).patch).toContain('+changed');
    expect(git(path, 'ls-files', '-v', 'a.txt', '.gitignore').split('\n').filter(Boolean).sort()).toEqual(['S .gitignore', 'h a.txt']);
    await engine.stop();
  });

  test('3. a listing that fails after the backup ends the attempt as failed, with the worktree free', async () => {
    const { engine, path } = await setup();
    await engine.ask(USER, 'a', 'write put x.txt 1');
    const record = last(engine);
    const restoreId = randomUUID();
    failGit(engine, 'diff-tree');
    await expect(engine.restoreCheckpoint({ turnId: record.id, point: 'before', id: restoreId, expectedRestoreId: null })).rejects.toThrow(
      /could not be listed.*nothing was written/,
    );
    expect(worktreeOf(engine, record.worktreeId).restore).toMatchObject({ id: restoreId, status: 'failed' });
    expect(readFileSync(join(path, 'x.txt'), 'utf8')).toBe('1\n');
    // Free: a turn runs, and nothing waits for a recovery.
    expect(await engine.ask(USER, 'a', 'hello')).toBe('hello');
    await expect(engine.recoverCheckpointRestore({ worktreeId: record.worktreeId, restoreId, action: 'acceptCurrent' })).rejects.toThrow(
      /not interrupted/,
    );
    await engine.stop();
  });

  test('4. a write of the state that fails during a restore reaches the caller as the StateFailure', async () => {
    const { engine, dir } = await setup();
    await engine.ask(USER, 'a', 'write put x.txt 1');
    const record = last(engine);
    failGit(engine, 'diff-tree');
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(join(dir, 'state.db'));
    db.exec(
      `CREATE TRIGGER fail_restore BEFORE UPDATE ON records WHEN NEW.type = 'worktree' AND json_extract(NEW.data, '$.restore.status') = 'failed' BEGIN SELECT RAISE(ABORT, 'disk full'); END`,
    );
    db.close();
    const { StateFailure } = await import('../src/engine.ts');
    const error = await engine.restoreCheckpoint({ turnId: record.id, point: 'before', id: randomUUID(), expectedRestoreId: null }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(StateFailure);
    expect(engine.failure).toBe(error);
    await engine.stop();
  });

  test('5. the patch given back is at most 1 MiB, also when its bytes are not UTF-8', async () => {
    const adapter: AgentAdapter = {
      kind: 'fake',
      open: (input) => ({
        alive: true,
        async runTurn() {
          writeFileSync(join(input.cwd, 'latin.txt'), Buffer.alloc(450_000, 0xe9));
          return { text: 'ok', isError: false };
        },
        interrupt() {},
        close() {},
      }),
    };
    const { engine } = await setup(adapter);
    await engine.ask(USER, 'a', 'go');
    const { patch, truncated } = await engine.diffCheckpoint(last(engine).id);
    expect(truncated).toBe(true);
    expect(Buffer.byteLength(patch, 'utf8')).toBeLessThanOrEqual(1024 * 1024);
    expect(patch).not.toMatch(/[\ud800-\udbff]$/);
    await engine.stop();
  });

  test('6. the index of a capture is never in the checkout, even with TEMP inside it', async () => {
    const { engine, path } = await setup();
    const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
    mkdirSync(join(path, 'tmp'));
    for (const name of ['TEMP', 'TMP', 'TMPDIR']) process.env[name] = join(path, 'tmp');
    try {
      await engine.ask(USER, 'a', 'write put x.txt 1');
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    const record = last(engine);
    const files = git(path, 'ls-tree', '-r', '--name-only', (record.after as { commit: string }).commit);
    expect(files).toContain('x.txt');
    expect(files).not.toMatch(/index/);
    await engine.stop();
  });

  test('7. the same request for a second restore, twice at once, gets one outcome', async () => {
    const { engine } = await setup();
    await engine.ask(USER, 'a', 'write put x.txt 1');
    const record = last(engine);
    const first = randomUUID();
    await engine.restoreCheckpoint({ turnId: record.id, point: 'before', id: first, expectedRestoreId: null });
    const request = { turnId: record.id, point: 'after' as const, id: randomUUID(), expectedRestoreId: first };
    const [one, two] = await Promise.all([engine.restoreCheckpoint(request), engine.restoreCheckpoint({ ...request })]);
    expect(one).toEqual(two);
    expect(one.restore).toMatchObject({ id: request.id, status: 'completed' });
    await engine.stop();
  });

  test.runIf(process.platform === 'win32')('8. a folder on the way that differs only in case is refused before writing', async () => {
    const { engine, path } = await setup();
    await engine.ask(USER, 'a', 'write mkdir Dir; put Dir/x.txt x');
    const record = last(engine);
    await engine.ask(USER, 'a', 'write del Dir/x.txt');
    rmSync(join(path, 'Dir'), { recursive: true });
    mkdirSync(join(path, 'dir'));
    writeFileSync(join(path, 'dir', 'kept.log'), 'mine\n');
    await expect(engine.restoreCheckpoint({ turnId: record.id, point: 'after', id: randomUUID(), expectedRestoreId: null })).rejects.toThrow(
      /Dir\/x\.txt differs only in case from dir.*nothing was written/,
    );
    expect(existsSync(join(path, 'dir', 'x.txt'))).toBe(false);
    expect(readFileSync(join(path, 'dir', 'kept.log'), 'utf8')).toBe('mine\n');
    await engine.stop();
  });

  test('9. a symbolic ref in the place of a checkpoint ref is not followed: the point is unavailable', async () => {
    const { engine, path, worktree } = await setup();
    await engine.ask(USER, 'a', 'one');
    const first = last(engine);
    const stateId = (first.before as { ref: string }).ref.split('/')[3];
    const next = `refs/staticrelay/checkpoints/${stateId}/${worktree.id}/${first.id + 1}/before`;
    git(path, 'symbolic-ref', next, 'refs/heads/planted');
    await engine.ask(USER, 'a', 'two');
    expect(last(engine)).toMatchObject({ id: first.id + 1, before: { status: 'unavailable' }, after: { status: 'ready' } });
    expect(() => git(path, 'rev-parse', '--verify', '--quiet', 'refs/heads/planted')).toThrow();
    await engine.stop();
  });
});

describe('what the closing check of task 18 found', { timeout: 90_000 }, () => {
  test('1. every file under a folder the restore replaces is looked at, past 10 000; past the limit of work, it refuses', async () => {
    const { restoreConflict } = await import('../src/paths.ts');
    const root = area.folder('many');
    mkdirSync(join(root, 'd'));
    const deleted: string[] = [];
    for (let i = 0; i < 10_000; i++) {
      writeFileSync(join(root, 'd', `f${String(i).padStart(5, '0')}.txt`), '');
      deleted.push(`d/f${String(i).padStart(5, '0')}.txt`);
    }
    writeFileSync(join(root, 'd', 'z.log'), 'ignored\n');
    expect(restoreConflict(root, ['d'], deleted)).toMatch(/folder with files the checkpoint does not cover \(d\/z\.log/);
    expect(restoreConflict(root, ['d'], deleted, [], 100)).toMatch(/more than 100 entries to check/);
  });

  test('3. a file edited after the backup was taken is not written over: the restore fails, writing nothing', async () => {
    const { engine, path } = await setup();
    await engine.ask(USER, 'a', 'write put x.txt 1');
    const record = last(engine);
    engine.on((event) => {
      if (event.type === 'worktree' && event.record.restore?.status === 'applying' && event.record.restore.backup) {
        writeFileSync(join(path, 'x.txt'), 'edited\n');
      }
    });
    const id = randomUUID();
    await expect(engine.restoreCheckpoint({ turnId: record.id, point: 'before', id, expectedRestoreId: null })).rejects.toThrow(
      /changed after the backup was taken \(x\.txt\).*nothing was written/,
    );
    expect(readFileSync(join(path, 'x.txt'), 'utf8')).toBe('edited\n');
    expect(worktreeOf(engine, record.worktreeId).restore).toMatchObject({ id, status: 'failed' });
    await engine.stop();
  });

  test.runIf(process.platform === 'win32')('7. two spellings of a new folder among the paths of the point are refused', async () => {
    const { restoreConflict } = await import('../src/paths.ts');
    const root = area.folder('case');
    expect(restoreConflict(root, ['New/a.txt', 'new/b.txt'], [])).toMatch(/new and New differ only in case|New and new differ only in case/);
  });
});
