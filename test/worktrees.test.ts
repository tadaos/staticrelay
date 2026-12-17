import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { Engine } from '../src/engine.ts';
import { Store } from '../src/store.ts';
import { USER, type EngineEvent, type WorktreeRecord } from '../src/types.ts';
import { git, placed, repository, scratchArea, tick } from './places.ts';

const area = scratchArea('worktrees');
afterAll(() => rmSync(area.base, { recursive: true, force: true, maxRetries: 5 }));

/** An engine with a state file, in a folder of its own; stopped by the test. */
function open(options: ConstructorParameters<typeof Engine>[0] = {}) {
  const dir = area.folder('state');
  const engine = new Engine({ dbPath: join(dir, 'state.db'), workDir: join(dir, '.relay'), ...options });
  return { engine, dir };
}

const reopen = (dir: string, options: ConstructorParameters<typeof Engine>[0] = {}) =>
  new Engine({ dbPath: join(dir, 'state.db'), workDir: join(dir, '.relay'), ...options });

describe('making a worktree', { timeout: 60_000 }, () => {
  test('refused with the state in memory', async () => {
    const engine = new Engine();
    const project = engine.addProject({ root: repository(area) });
    await expect(engine.createWorktree({ id: randomUUID(), projectId: project.id })).rejects.toThrow(/state file/);
    await engine.stop();
  });

  test('from HEAD by default, on a branch of its own, in a folder of the engine; dirty files stay where they are', async () => {
    const { engine, dir } = open();
    const root = repository(area);
    writeFileSync(join(root, 'a.txt'), 'changed, not committed\n');
    writeFileSync(join(root, 'loose.txt'), 'untracked\n');
    const project = engine.addProject({ root });
    const events: EngineEvent[] = [];
    engine.on((event) => events.push(event));
    const id = randomUUID();
    const worktree = await engine.createWorktree({ id, projectId: project.id });
    const head = git(root, 'rev-parse', 'HEAD').trim();
    expect(worktree).toEqual({
      id,
      projectId: project.id,
      path: expect.stringContaining(join('.relay', 'wt')),
      baseRef: 'HEAD',
      baseCommit: head,
      gitCommonDir: expect.any(String),
      gitDir: expect.stringMatching(/[\\/]worktrees[\\/]/),
      branch: `relay/${id.slice(0, 8)}`,
      status: 'ready',
    });
    expect(worktree.path.startsWith(dir)).toBe(true);
    expect(readFileSync(join(worktree.path, 'a.txt'), 'utf8')).toBe('one\n');
    expect(existsSync(join(worktree.path, 'loose.txt'))).toBe(false);
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('changed, not committed\n');
    expect(git(root, 'branch', '--show-current').trim()).toBe('main');
    expect(git(root, 'rev-parse', `refs/heads/relay/${id.slice(0, 8)}`).trim()).toBe(head);
    await tick();
    expect(events.filter((event) => event.type === 'worktree').map((event) => (event.record as WorktreeRecord).status)).toEqual(['creating', 'creating', 'ready']);
    // The second, still creating, stores Git's folder for the checkout and the engine's mark in it.
    expect(readFileSync(join(worktree.gitDir!, 'staticrelay-id'), 'utf8')).toContain(id);
    expect(engine.snapshot().worktrees).toEqual([worktree]);
    await engine.stop();
  });

  test('from a commit or a local ref; a base that is not one, or looks like an option, is refused', async () => {
    const { engine } = open();
    const root = repository(area);
    const first = git(root, 'rev-parse', 'HEAD').trim();
    writeFileSync(join(root, 'b.txt'), 'two\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'second');
    git(root, 'branch', 'older', first);
    const project = engine.addProject({ root });
    const bySha = await engine.createWorktree({ id: randomUUID(), projectId: project.id, baseRef: first });
    expect(bySha).toMatchObject({ baseRef: first, baseCommit: first, status: 'ready' });
    expect(existsSync(join(bySha.path, 'b.txt'))).toBe(false);
    const byRef = await engine.createWorktree({ id: randomUUID(), projectId: project.id, baseRef: 'older', branch: 'feature/x' });
    expect(byRef).toMatchObject({ baseRef: 'older', baseCommit: first, branch: 'feature/x' });
    await expect(engine.createWorktree({ id: randomUUID(), projectId: project.id, baseRef: 'nope' })).rejects.toThrow(/does not name a commit/);
    await expect(engine.createWorktree({ id: randomUUID(), projectId: project.id, baseRef: '--help' })).rejects.toThrow(/must not start with "-"/);
    await expect(engine.createWorktree({ id: randomUUID(), projectId: project.id, branch: '-b' })).rejects.toThrow(/must not start with "-"/);
    await expect(engine.createWorktree({ id: randomUUID(), projectId: project.id, branch: 'a..b' })).rejects.toThrow(/not a valid name for a new branch/);
    await expect(engine.createWorktree({ id: randomUUID(), projectId: project.id, branch: 'feature/x' })).rejects.toThrow(/already exists/);
    await expect(engine.createWorktree({ id: 'not-a-uuid', projectId: project.id })).rejects.toThrow(/UUID/);
    // Nothing is stored for a request that did not pass.
    expect(engine.snapshot().worktrees).toHaveLength(2);
    await engine.stop();
  });

  test('a root that is not the top of a checkout with a commit is refused', async () => {
    const { engine } = open();
    const plain = engine.addProject({ root: area.folder('plain') });
    await expect(engine.createWorktree({ id: randomUUID(), projectId: plain.id })).rejects.toThrow(/not a Git checkout/);
    const empty = area.folder('empty');
    git(empty, 'init', '-q');
    const fresh = engine.addProject({ root: empty });
    await expect(engine.createWorktree({ id: randomUUID(), projectId: fresh.id })).rejects.toThrow(/no commit/);
    const root = repository(area);
    const sub = join(root, 'sub');
    mkdirSync(sub);
    const inner = engine.addProject({ root: sub });
    await expect(engine.createWorktree({ id: randomUUID(), projectId: inner.id })).rejects.toThrow(/not the top/);
    await engine.stop();
  });

  test('the same request twice gets one worktree; other parameters under the id are refused', async () => {
    const { engine } = open();
    const project = engine.addProject({ root: repository(area) });
    const id = randomUUID();
    const [one, two] = await Promise.all([
      engine.createWorktree({ id, projectId: project.id }),
      engine.createWorktree({ id: id.toUpperCase(), projectId: project.id }),
    ]);
    expect(one).toEqual(two);
    expect(await engine.createWorktree({ id, projectId: project.id })).toEqual(one);
    await expect(engine.createWorktree({ id, projectId: project.id, branch: 'other' })).rejects.toThrow(/other parameters/);
    expect(engine.snapshot().worktrees).toHaveLength(1);
    await engine.stop();
  });

  test('the setup runs only when asked, in the worktree; a failure keeps the checkout', async () => {
    const { engine } = open();
    const root = repository(area);
    writeFileSync(join(root, 'setup.mjs'), "import { writeFileSync } from 'node:fs';\nif (process.argv[2] === 'fail') process.exit(3);\nwriteFileSync('made.txt', process.cwd());\n");
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'setup');
    const project = engine.addProject({ root, setup: { command: process.execPath, args: ['setup.mjs'] } });
    const plain = await engine.createWorktree({ id: randomUUID(), projectId: project.id });
    expect(existsSync(join(plain.path, 'made.txt'))).toBe(false);
    const set = await engine.createWorktree({ id: randomUUID(), projectId: project.id, runSetup: true });
    expect(set).toMatchObject({ status: 'ready', runSetup: true });
    expect(readFileSync(join(set.path, 'made.txt'), 'utf8')).toBe(set.path);
    engine.updateProject(project.id, { setup: { command: process.execPath, args: ['setup.mjs', 'fail'] } });
    const failed = await engine.createWorktree({ id: randomUUID(), projectId: project.id, runSetup: true });
    expect(failed).toMatchObject({ status: 'failed', error: 'the setup exited with code 3' });
    expect(existsSync(join(failed.path, 'setup.mjs'))).toBe(true);
    engine.updateProject(project.id, { setup: null });
    await expect(engine.createWorktree({ id: randomUUID(), projectId: project.id, runSetup: true })).rejects.toThrow(/no setup command/);
    await engine.stop();
  });

  test('a setup past its time limit is killed; a stop during one kills it and records how it ended', async () => {
    const { engine, dir } = open({ setupTimeoutMs: 300 });
    const root = repository(area);
    const project = engine.addProject({ root, setup: { command: process.execPath, args: ['-e', 'setTimeout(() => {}, 60000)'] } });
    const late = await engine.createWorktree({ id: randomUUID(), projectId: project.id, runSetup: true });
    expect(late).toMatchObject({ status: 'failed', error: 'the setup did not end within 300 ms' });
    await engine.stop();
    const second = reopen(dir, { setupTimeoutMs: 60_000 });
    // A setup that says when it runs: the stop comes once it does.
    second.updateProject(project.id, { setup: { command: process.execPath, args: ['-e', "require('fs').writeFileSync('started.txt', ''); setTimeout(() => {}, 60000)"] } });
    const id = randomUUID();
    const making = second.createWorktree({ id, projectId: project.id, runSetup: true });
    for (let i = 0; i < 1000 && !second.snapshot().worktrees!.some((w) => w.id === id && existsSync(join(w.path, 'started.txt'))); i++) await tick(20);
    const started = Date.now();
    await second.stop();
    expect(Date.now() - started).toBeLessThan(6000);
    expect(await making).toMatchObject({ status: 'failed' });
    const after = reopen(dir);
    expect(after.snapshot().worktrees!.find((w) => w.id === id)).toMatchObject({ status: 'failed', error: 'the setup was stopped (the engine stopped)' });
    await after.stop();
  });
});

describe('agents in worktrees', { timeout: 60_000 }, () => {
  test('an agent moves to a worktree that is ready and works there; one agent per worktree', async () => {
    const { engine } = open();
    const root = repository(area);
    const project = engine.addProject({ root });
    const { adapter, opens } = placed();
    engine.addAgent({ name: 'a', adapter, workspace: { projectId: project.id } });
    engine.addAgent({ name: 'b', adapter, workspace: { projectId: project.id } });
    const worktree = await engine.createWorktree({ id: randomUUID(), projectId: project.id });
    const place = { projectId: project.id, worktreeId: worktree.id };
    const moved = await engine.moveAgentWorkspace('a', { projectId: project.id }, place);
    expect(moved).toMatchObject({ cwd: worktree.path, workspace: place });
    expect(await engine.ask(USER, 'a', 'where')).toBe(`${worktree.path}|s1`);
    expect(opens[0]!.cwd).toBe(worktree.path);
    await expect(engine.moveAgentWorkspace('b', { projectId: project.id }, place)).rejects.toThrow(/a works in worktree/);
    // Its folder is the worktree's: not as a folder of its own, nor as a project, by any alias.
    expect(() => engine.addAgent({ name: 'c', adapter, cwd: join(worktree.path, 'sub') })).toThrow(/is in worktree/);
    expect(() => engine.addAgent({ name: 'c', adapter, cwd: worktree.path.toUpperCase() })).toThrow(/is in worktree/);
    await expect(engine.moveAgentWorkspace('b', { projectId: project.id }, { cwd: worktree.path })).rejects.toThrow(/is in worktree/);
    expect(() => engine.addProject({ root: worktree.path })).toThrow(/cannot be a project/);
    // No helper and no copy there in this cut; a peer that exists still takes tasks.
    expect(() => engine.forkAgent('a', { name: 'd' })).toThrow(/managed worktree/);
    await engine.stop();
  });

  test('a worktree not ready, of another project or unknown is refused', async () => {
    const { engine } = open();
    const root = repository(area);
    const project = engine.addProject({ root, setup: { command: process.execPath, args: ['-e', 'process.exit(1)'] } });
    const other = engine.addProject({ root: repository(area) });
    const { adapter } = placed();
    engine.addAgent({ name: 'a', adapter, workspace: { projectId: project.id } });
    const failed = await engine.createWorktree({ id: randomUUID(), projectId: project.id, runSetup: true });
    expect(failed.status).toBe('failed');
    await expect(engine.moveAgentWorkspace('a', { projectId: project.id }, { projectId: project.id, worktreeId: failed.id })).rejects.toThrow(
      /is failed/,
    );
    await expect(engine.moveAgentWorkspace('a', { projectId: project.id }, { projectId: other.id, worktreeId: failed.id })).rejects.toThrow(
      /unknown worktree/,
    );
    await expect(engine.moveAgentWorkspace('a', { projectId: project.id }, { projectId: project.id, worktreeId: 'x' })).rejects.toThrow(/unknown worktree/);
    await engine.stop();
  });

  test('a checkout gone or moved away refuses the turn, saying why; the agent can be moved out', async () => {
    const { engine } = open();
    const root = repository(area);
    const project = engine.addProject({ root });
    const { adapter, opens } = placed();
    engine.addAgent({ name: 'a', adapter, workspace: { projectId: project.id } });
    const worktree = await engine.createWorktree({ id: randomUUID(), projectId: project.id });
    await engine.moveAgentWorkspace('a', { projectId: project.id }, { projectId: project.id, worktreeId: worktree.id });
    // Not a checkout of the repository anymore: its link to it is gone.
    renameSync(join(worktree.path, '.git'), join(worktree.path, 'git-link'));
    await expect(engine.ask(USER, 'a', 'where')).rejects.toThrow(/no longer a Git checkout|no longer a checkout/);
    expect(opens).toHaveLength(0);
    renameSync(join(worktree.path, 'git-link'), join(worktree.path, '.git'));
    expect(await engine.ask(USER, 'a', 'where')).toBe(`${worktree.path}|s1`);
    await engine.moveAgentWorkspace('a', { projectId: project.id, worktreeId: worktree.id }, { projectId: project.id });
    expect(engine.agentRecord('a')).toMatchObject({ cwd: root, workspace: { projectId: project.id } });
    await engine.stop();
  });

  test('an agent in a worktree creates no helper with delegate; one it can reach takes the task', async () => {
    const { engine } = open();
    const root = repository(area);
    const project = engine.addProject({ root });
    const worktree = await engine.createWorktree({ id: randomUUID(), projectId: project.id });
    const said: string[] = [];
    const { adapter } = placed();
    engine.addAgent({ name: 'peer', adapter, workspace: { projectId: project.id } });
    const delegating = placed('fake', () => {});
    const original = delegating.adapter.open.bind(delegating.adapter);
    delegating.adapter.open = (input) => {
      const session = original(input);
      return {
        ...session,
        alive: true,
        runTurn: async (prompt: string) => {
          // Only on the user's message: the result of the task wakes it with another turn, which delegates nothing.
          if (!prompt.endsWith('\ngo')) return { text: 'thanks', isError: false };
          for (const request of [{ task: 'help' }, { task: 'help', agent: 'peer' }]) {
            try {
              said.push(`ok ${(await bridgeOf(engine, 'a').delegate(request)).taskId}`);
            } catch (error) {
              said.push(error instanceof Error ? error.message : String(error));
            }
          }
          return { text: 'done', isError: false };
        },
      };
    };
    engine.addAgent({ name: 'a', adapter: delegating.adapter, workspace: { projectId: project.id } });
    await engine.moveAgentWorkspace('a', { projectId: project.id }, { projectId: project.id, worktreeId: worktree.id });
    await engine.ask(USER, 'a', 'go');
    expect(said[0]).toMatch(/managed worktree, where no helper can be created/);
    expect(said[1]).toMatch(/^ok \d+$/);
    await engine.idle();
    await engine.stop();
  });
});

/** The bridge caller of `name`'s live session, as the MCP tools reach the engine. */
function bridgeOf(engine: Engine, name: string) {
  const engineAny = engine as unknown as {
    agents: Map<string, { context?: { secret: string } }>;
    callerFor(secret: string): { delegate(request: unknown): Promise<{ taskId: number }> } | undefined;
  };
  const secret = engineAny.agents.get(name)!.context!.secret;
  return engineAny.callerFor(secret)!;
}

describe('removing a worktree', { timeout: 60_000 }, () => {
  test('refused while an agent works in it; once it moved, the folder goes and the branch stays', async () => {
    const { engine } = open();
    const root = repository(area);
    const project = engine.addProject({ root });
    const { adapter } = placed();
    engine.addAgent({ name: 'a', adapter, workspace: { projectId: project.id } });
    const worktree = await engine.createWorktree({ id: randomUUID(), projectId: project.id });
    const place = { projectId: project.id, worktreeId: worktree.id };
    await engine.moveAgentWorkspace('a', { projectId: project.id }, place);
    await engine.ask(USER, 'a', 'one');
    await expect(engine.removeWorktree(worktree.id)).rejects.toThrow(/a works in worktree/);
    expect(() => engine.removeProject(project.id)).toThrow(/agents work in project/);
    // Removed, the agent still holds it; restored, it is back there.
    engine.removeAgent('a');
    await expect(engine.removeWorktree(worktree.id)).rejects.toThrow(/a works in worktree/);
    engine.restoreAgent('a', adapter);
    expect(engine.agentRecord('a')).toMatchObject({ workspace: place, cwd: worktree.path });
    await engine.moveAgentWorkspace('a', place, { projectId: project.id });
    expect(() => engine.removeProject(project.id)).toThrow(/agents work in project/);
    const removed = await engine.removeWorktree(worktree.id);
    expect(removed).toMatchObject({ id: worktree.id, status: 'removed' });
    expect(existsSync(worktree.path)).toBe(false);
    expect(git(root, 'rev-parse', '--verify', `refs/heads/${worktree.branch}`).trim()).toBe(worktree.baseCommit);
    expect(await engine.removeWorktree(worktree.id)).toEqual(removed);
    await engine.moveAgentWorkspace('a', { projectId: project.id }, { cwd: area.base });
    expect(engine.removeProject(project.id).removed).toBe(true);
    await engine.stop();
  });

  test('a checkout with changes is refused by Git, and stays as it was', async () => {
    const { engine } = open();
    const project = engine.addProject({ root: repository(area) });
    const worktree = await engine.createWorktree({ id: randomUUID(), projectId: project.id });
    writeFileSync(join(worktree.path, 'a.txt'), 'edited\n');
    await expect(engine.removeWorktree(worktree.id)).rejects.toThrow(/modified or untracked/);
    expect(engine.snapshot().worktrees![0]).toEqual(worktree);
    expect(readFileSync(join(worktree.path, 'a.txt'), 'utf8')).toBe('edited\n');
    expect(() => engine.removeProject(project.id)).toThrow(/still has worktrees/);
    await engine.stop();
  });

  test('waits for the process of a session that worked in it; one that does not end refuses the removal', async () => {
    const { engine } = open({ interruptGraceMs: 30, exitCapMs: 60 });
    const root = repository(area);
    const project = engine.addProject({ root });
    const fake = placed();
    engine.addAgent({ name: 'a', adapter: fake.adapter, workspace: { projectId: project.id } });
    const worktree = await engine.createWorktree({ id: randomUUID(), projectId: project.id });
    await engine.moveAgentWorkspace('a', { projectId: project.id }, { projectId: project.id, worktreeId: worktree.id });
    await engine.ask(USER, 'a', 'one');
    fake.hold();
    // The move out closes its process, which does not end: the move is refused, and so is the removal.
    await expect(engine.moveAgentWorkspace('a', { projectId: project.id, worktreeId: worktree.id }, { projectId: project.id })).rejects.toThrow(
      /did not end/,
    );
    engine.removeAgent('a');
    await engine.moveAgentWorkspace('a', { projectId: project.id, worktreeId: worktree.id }, { projectId: project.id }).catch((error) => {
      expect(String(error)).toMatch(/did not end/);
    });
    fake.release();
    await engine.moveAgentWorkspace('a', { projectId: project.id, worktreeId: worktree.id }, { projectId: project.id });
    expect((await engine.removeWorktree(worktree.id)).status).toBe('removed');
    await engine.stop();
  });

  test('a checkout gone by hand: removed once Git no longer lists it', async () => {
    const { engine } = open();
    const root = repository(area);
    const project = engine.addProject({ root });
    const worktree = await engine.createWorktree({ id: randomUUID(), projectId: project.id });
    rmSync(worktree.path, { recursive: true, force: true });
    await expect(engine.removeWorktree(worktree.id)).rejects.toThrow(/git worktree prune/);
    expect(engine.snapshot().worktrees![0]!.status).toBe('ready');
    git(root, 'worktree', 'prune');
    expect((await engine.removeWorktree(worktree.id)).status).toBe('removed');
    await engine.stop();
  });

  test.runIf(process.platform === 'win32')('a folder held by another process (Windows): the removal fails, the folder is kept for a look', async () => {
    const { engine } = open();
    const root = repository(area);
    mkdirSync(join(root, 'sub'));
    writeFileSync(join(root, 'sub', 'b.txt'), 'two\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'sub');
    const project = engine.addProject({ root });
    const worktree = await engine.createWorktree({ id: randomUUID(), projectId: project.id });
    // A process whose current folder is in the checkout: Windows does not let that folder go.
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { cwd: join(worktree.path, 'sub'), stdio: 'ignore' });
    await tick(300);
    try {
      await expect(engine.removeWorktree(worktree.id)).rejects.toThrow();
    } finally {
      holder.kill();
      await new Promise((done) => holder.once('exit', done));
    }
    const after = engine.snapshot().worktrees![0]!;
    // Refused before Git deleted anything, it is as it was; a removal cut midway is failed, its folder kept.
    if (after.status === 'failed') expect(after.error).toMatch(/its removal did not complete/);
    else expect(after).toEqual(worktree);
    expect(existsSync(worktree.path)).toBe(true);
    await engine.stop();
  });
});

describe('the state of worktrees', { timeout: 60_000 }, () => {
  test('a crash while making or removing: failed, or removed when Git shows it gone; a second open changes nothing', async () => {
    const { engine, dir } = open();
    const root = repository(area);
    const project = engine.addProject({ root });
    const kept = await engine.createWorktree({ id: randomUUID(), projectId: project.id });
    const gone = await engine.createWorktree({ id: randomUUID(), projectId: project.id });
    const making = await engine.createWorktree({ id: randomUUID(), projectId: project.id });
    await engine.stop();
    // As a crash would leave them: removals and a making cut midway.
    git(root, 'worktree', 'remove', gone.path);
    const store = new Store(join(dir, 'state.db'));
    store.put([
      { type: 'worktree', record: { ...kept, status: 'removing' } },
      { type: 'worktree', record: { ...gone, status: 'removing' } },
      { type: 'worktree', record: { ...making, status: 'creating' } },
    ]);
    store.close();
    const second = reopen(dir);
    const byId = (engine: Engine) => new Map(engine.snapshot().worktrees!.map((record) => [record.id, record]));
    expect(byId(second).get(kept.id)).toMatchObject({ status: 'failed', error: expect.stringContaining('removal short') });
    expect(byId(second).get(gone.id)).toMatchObject({ status: 'removed' });
    expect(byId(second).get(making.id)).toMatchObject({ status: 'failed', error: expect.stringContaining('making short') });
    expect(existsSync(kept.path)).toBe(true);
    const seq = second.snapshot().seq;
    await second.stop();
    const third = reopen(dir);
    expect(third.snapshot().seq).toBe(seq);
    // A failed one can be removed by hand, through the engine.
    expect((await third.removeWorktree(kept.id)).status).toBe('removed');
    await third.stop();
  });
});

describe('what the review of parts 1 and 2 of task 18 found', { timeout: 90_000 }, () => {
  test('1. another checkout at the path, or a pointer left by a move, is not the worktree: nothing is removed, no agent goes there', async () => {
    const { engine } = open();
    const root = repository(area);
    const project = engine.addProject({ root });
    const first = await engine.createWorktree({ id: randomUUID(), projectId: project.id });
    expect(first.gitDir).toMatch(/[\\/]worktrees[\\/]/);
    // Moved by hand, and another checkout made where it was.
    const away = join(area.folder('away'), 'moved');
    git(root, 'worktree', 'move', first.path, away);
    git(root, 'worktree', 'add', '-q', '-b', 'other', first.path);
    await expect(engine.removeWorktree(first.id)).rejects.toThrow(/no longer a checkout made for it.*nothing was removed/);
    expect(existsSync(join(first.path, 'a.txt'))).toBe(true);
    expect(engine.snapshot().worktrees!.find((w) => w.id === first.id)!.status).toBe('ready');
    // A folder left with a pointer to the moved checkout's entry is not it either.
    const second = await engine.createWorktree({ id: randomUUID(), projectId: project.id });
    const elsewhere = join(area.folder('away'), 'moved');
    git(root, 'worktree', 'move', second.path, elsewhere);
    mkdirSync(second.path);
    writeFileSync(join(second.path, '.git'), `gitdir: ${second.gitDir}\n`);
    engine.addAgent({ name: 'a', adapter: placed().adapter, workspace: { projectId: project.id } });
    await expect(engine.moveAgentWorkspace('a', { projectId: project.id }, { projectId: project.id, worktreeId: second.id })).rejects.toThrow(
      /no longer/,
    );
    expect(engine.agentRecord('a')!.workspace).toEqual({ projectId: project.id });
    await engine.stop();
  });

  test('3. a folder named "..notes" in a worktree is in it', async () => {
    const { within } = await import('../src/paths.ts');
    const { engine } = open();
    const project = engine.addProject({ root: repository(area) });
    const worktree = await engine.createWorktree({ id: randomUUID(), projectId: project.id });
    const notes = join(worktree.path, '..notes');
    mkdirSync(notes);
    expect(within(notes, worktree.path)).toBe(true);
    expect(within(join(worktree.path, '..', 'other'), worktree.path)).toBe(false);
    expect(() => engine.addAgent({ name: 'b', adapter: placed().adapter, cwd: notes })).toThrow(/is in worktree/);
    await engine.stop();
  });

  test('4. a schedule that comes due during a move waits for it, and runs in the new folder', async () => {
    const { engine } = open({ interruptGraceMs: 2_000, exitCapMs: 2_000 });
    const root = repository(area);
    const other = area.folder('other');
    const fake = placed();
    engine.addAgent({ name: 'a', adapter: fake.adapter, cwd: root });
    await engine.ask(USER, 'a', 'one');
    const schedule = engine.addSchedule({ agent: 'a', text: 'where', when: { type: 'once', at: Date.now() + 3_600_000 } });
    fake.hold();
    const moving = engine.moveAgentWorkspace('a', { cwd: root }, { cwd: other });
    await tick(50);
    const ran = engine.runSchedule(schedule.id);
    expect(ran).toMatchObject({ lastStatus: 'started', runs: 1 });
    fake.release();
    expect((await moving).cwd).toBe(other);
    await engine.idle();
    expect(fake.opens.at(-1)!.cwd).toBe(other);
    const turns = engine.snapshot().turns;
    expect(turns.at(-1)).toMatchObject({ status: 'completed', text: `${other}|s2` });
    await engine.stop();
  });

  test('5. a fork still to be made from a conversation of another folder is given up when the agent comes back elsewhere', async () => {
    const { engine } = open();
    const root = repository(area);
    const project = engine.addProject({ root });
    const { adapter, opens } = placed();
    engine.addAgent({ name: 'a', adapter, workspace: { projectId: project.id } });
    await engine.ask(USER, 'a', 'one');
    engine.forkAgent('a', { name: 'b', cwd: root });
    expect(engine.agentRecord('b')!.forkFrom).toBeDefined();
    engine.removeAgent('b');
    const other = area.folder('other');
    engine.addAgent({ name: 'b', adapter, cwd: other });
    expect(engine.agentRecord('b')!.forkFrom).toBeUndefined();
    await engine.ask(USER, 'b', 'where');
    expect(opens.at(-1)).toMatchObject({ cwd: other });
    expect(opens.at(-1)!.forkFrom).toBeUndefined();
    await engine.stop();
  });

  test('6. a setup taken away as the worktree is being made does not run; the project given back is a copy', async () => {
    const { engine } = open();
    const root = repository(area);
    const project = engine.addProject({ root, setup: { command: process.execPath, args: ['-e', "require('fs').writeFileSync('ran.txt', '1')"] } });
    project.setup!.args!.push('--changed-from-outside');
    expect(engine.updateProject(project.id, { title: 'same' }).setup!.args).toEqual(['-e', "require('fs').writeFileSync('ran.txt', '1')"]);
    engine.on((event) => {
      if (event.type === 'worktree' && event.record.status === 'creating') engine.updateProject(project.id, { setup: null });
    });
    const made = await engine.createWorktree({ id: randomUUID(), projectId: project.id, runSetup: true });
    expect(made).toMatchObject({ status: 'failed', error: expect.stringContaining('no longer has a setup command') });
    expect(existsSync(join(made.path, 'ran.txt'))).toBe(false);
    await engine.stop();
  });

  test('7. a removal is not confirmed without the repository to ask: neither on reopening nor by hand', async () => {
    const { engine, dir } = open();
    const root = repository(area);
    const project = engine.addProject({ root });
    const worktree = await engine.createWorktree({ id: randomUUID(), projectId: project.id });
    await engine.stop();
    const store = new Store(join(dir, 'state.db'));
    store.put([{ type: 'worktree', record: { ...worktree, status: 'removing' } }]);
    store.close();
    // The repository and the checkout out of place for a while.
    const repoAside = `${root} fora`;
    const treeAside = `${worktree.path}-fora`;
    renameSync(worktree.path, treeAside);
    renameSync(root, repoAside);
    const second = reopen(dir);
    expect(second.snapshot().worktrees![0]).toMatchObject({ status: 'failed' });
    await expect(second.removeWorktree(worktree.id)).rejects.toThrow(/cannot be reached.*nothing was changed/);
    renameSync(repoAside, root);
    renameSync(treeAside, worktree.path);
    expect(git(root, 'worktree', 'list')).toContain(worktree.branch);
    expect((await second.removeWorktree(worktree.id)).status).toBe('removed');
    await second.stop();
  });

  test('8. a failed write while putting a refused removal back reaches the caller as the StateFailure', async () => {
    const { engine, dir } = open();
    const project = engine.addProject({ root: repository(area) });
    const worktree = await engine.createWorktree({ id: randomUUID(), projectId: project.id });
    writeFileSync(join(worktree.path, 'a.txt'), 'dirty\n');
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(join(dir, 'state.db'));
    db.exec(
      `CREATE TRIGGER fail_back BEFORE UPDATE ON records WHEN NEW.type = 'worktree' AND json_extract(NEW.data, '$.status') = 'ready' BEGIN SELECT RAISE(ABORT, 'disk full'); END`,
    );
    db.close();
    const { StateFailure } = await import('../src/engine.ts');
    const error = await engine.removeWorktree(worktree.id).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(StateFailure);
    await engine.stop();
  });

  test('9. a move with nothing of the session to clear is one write', async () => {
    const { engine } = open();
    const root = repository(area);
    const other = area.folder('other');
    engine.addAgent({ name: 'a', adapter: placed().adapter, cwd: root });
    await engine.ask(USER, 'a', 'one');
    await engine.idle();
    const events: EngineEvent[] = [];
    engine.on((event) => events.push(event));
    await engine.moveAgentWorkspace('a', { cwd: root }, { cwd: other });
    await tick();
    expect(events.filter((event) => event.type === 'agent')).toHaveLength(1);
    await engine.stop();
  });

  test('10. a branch name Git would expand, such as @{-1}, is refused before anything is stored', async () => {
    const { engine } = open();
    const root = repository(area);
    git(root, 'checkout', '-q', '-b', 'side');
    git(root, 'checkout', '-q', 'main');
    const project = engine.addProject({ root });
    await expect(engine.createWorktree({ id: randomUUID(), projectId: project.id, branch: '@{-1}' })).rejects.toThrow(/not a valid name for a new branch/);
    expect(engine.snapshot().worktrees).toEqual([]);
    await engine.stop();
  });

  test('11. output past the limit is never a success; a setup that writes a lot is not cut for it', async () => {
    const { runHost } = await import('../src/git.ts');
    const cut = await runHost(process.execPath, ['-e', "process.stdout.write('x'.repeat(100000))"], { cwd: area.base, timeoutMs: 10_000, maxOutput: 10 }).result;
    expect(cut).toMatchObject({ code: null, truncated: true });
    const { engine } = open();
    const project = engine.addProject({
      root: repository(area),
      setup: { command: process.execPath, args: ['-e', "for (let i = 0; i < 50; i++) process.stdout.write('y'.repeat(10000))"] },
    });
    expect(await engine.createWorktree({ id: randomUUID(), projectId: project.id, runSetup: true })).toMatchObject({ status: 'ready' });
    await engine.stop();
  });

  test('12. a removal while the worktree is being made (its setup running) is refused, not waited for', async () => {
    const { engine } = open();
    const project = engine.addProject({ root: repository(area), setup: { command: process.execPath, args: ['-e', 'setTimeout(() => {}, 1500)'] } });
    const id = randomUUID();
    const making = engine.createWorktree({ id, projectId: project.id, runSetup: true });
    for (let i = 0; i < 500 && !engine.snapshot().worktrees!.some((w) => w.id === id); i++) await tick(10);
    await expect(engine.removeWorktree(id)).rejects.toThrow(/busy with another operation/);
    expect((await making).status).toBe('ready');
    await engine.stop();
  });
});

describe('what the closing check of task 18 found', { timeout: 90_000 }, () => {
  test('2. a checkout Git made again at the same path, with the same folder of Git, lacks the mark: refused, left alone', async () => {
    const { engine } = open();
    const root = repository(area);
    const project = engine.addProject({ root });
    const worktree = await engine.createWorktree({ id: randomUUID(), projectId: project.id });
    git(root, 'worktree', 'remove', worktree.path);
    git(root, 'worktree', 'add', '-q', '-b', 'replacement', worktree.path);
    expect(git(worktree.path, 'rev-parse', '--path-format=absolute', '--git-dir').trim().toLowerCase()).toBe(worktree.gitDir!.replace(/\\/g, '/').toLowerCase());
    engine.addAgent({ name: 'a', adapter: placed().adapter, workspace: { projectId: project.id } });
    await expect(engine.moveAgentWorkspace('a', { projectId: project.id }, { projectId: project.id, worktreeId: worktree.id })).rejects.toThrow(
      /lacks the engine's mark/,
    );
    await expect(engine.removeWorktree(worktree.id)).rejects.toThrow(/lacks the engine's mark.*nothing was removed/);
    expect(existsSync(join(worktree.path, 'a.txt'))).toBe(true);
    expect(git(root, 'branch', '--list', 'replacement')).toContain('replacement');
    await engine.stop();
  });

  test('4. turn.continue is refused during a move; a continuation that waited while the agent left its conversation is cancelled', async () => {
    const { engine, dir } = open({ interruptGraceMs: 60_000 });
    const root = repository(area);
    const { adapter } = placed();
    engine.addAgent({ name: 'a', adapter, cwd: root });
    await engine.ask(USER, 'a', 'one');
    const turn = engine.snapshot().turns.at(-1)!;
    await engine.stop();
    // As a crash in the middle of that turn would leave it.
    const store = new Store(join(dir, 'state.db'));
    store.put([{ type: 'turn', record: { ...turn, status: 'running', endedAt: undefined, text: undefined } }]);
    store.close();
    const second = reopen(dir, { interruptGraceMs: 60_000 });
    second.addAgent({ name: 'a', adapter, cwd: root });
    const inner = second as unknown as {
      reserved: Map<string, string>;
      processes: Map<string, { session: { close(): void }; gone: boolean; exitListeners: Set<() => void> }>;
    };
    inner.reserved.set('a', 'moving to another folder');
    expect(() => second.continueInterrupted('a')).toThrow(/moving to another folder/);
    inner.reserved.delete('a');
    // An earlier process of the name still running: the continuation waits in the queue meanwhile.
    const earlier = { session: { close() {} }, gone: false, exitListeners: new Set<() => void>() };
    inner.processes.set('a', earlier);
    const [queued] = second.continueInterrupted('a');
    second.resetSession('a');
    earlier.gone = true;
    for (const told of [...earlier.exitListeners]) told();
    await second.idle();
    const message = second.snapshot().messages.find((record) => record.id === queued!.id)!;
    expect(message).toMatchObject({ status: 'cancelled', reason: expect.stringContaining('no longer in the conversation') });
    expect(second.snapshot().turns.filter((record) => record.messageId === message.id)).toEqual([]);
    await second.stop();
  });

  test('5. a descendant that keeps the output open holds neither the setup nor a call that reads output', async () => {
    const { runHost } = await import('../src/git.ts');
    // The child lives 4 s with the parent's output; the parent ends at once.
    const script = "require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 4000)'], { stdio: 'inherit', detached: true }).unref(); console.log('done')";
    const started = Date.now();
    const read = await runHost(process.execPath, ['-e', script], { cwd: area.base, timeoutMs: 30_000, maxOutput: 1024 }).result;
    expect(read.code).toBe(0);
    expect(read.stdout.toString()).toContain('done');
    expect(Date.now() - started).toBeLessThan(3_800);
    const { engine } = open();
    const project = engine.addProject({ root: repository(area), setup: { command: process.execPath, args: ['-e', script] } });
    const setupStarted = Date.now();
    expect(await engine.createWorktree({ id: randomUUID(), projectId: project.id, runSetup: true })).toMatchObject({ status: 'ready' });
    expect(Date.now() - setupStarted).toBeLessThan(3_800);
    await engine.stop();
    await tick(4_200);
  });

  test('6. the identity is stored before the setup runs: a crash during it leaves a checkout the engine can remove', async () => {
    const { engine, dir } = open();
    const project = engine.addProject({ root: repository(area), setup: { command: process.execPath, args: ['-e', 'setTimeout(() => {}, 60000)'] } });
    const id = randomUUID();
    const seen: WorktreeRecord[] = [];
    engine.on((event) => {
      if (event.type === 'worktree') seen.push(event.record);
    });
    const making = engine.createWorktree({ id, projectId: project.id, runSetup: true });
    for (let i = 0; i < 500 && !seen.some((record) => record.gitDir); i++) await tick(20);
    expect(seen.find((record) => record.gitDir)).toMatchObject({ status: 'creating' });
    await engine.stop();
    await making;
    // As after a crash: the record still creating, with its identity.
    const store = new Store(join(dir, 'state.db'));
    const record = store.get<WorktreeRecord>('worktree', id)!;
    store.put([{ type: 'worktree', record: { ...record, status: 'creating', error: undefined } }]);
    store.close();
    const second = reopen(dir);
    expect(second.snapshot().worktrees![0]).toMatchObject({ status: 'failed', gitDir: expect.any(String) });
    expect((await second.removeWorktree(id)).status).toBe('removed');
    await second.stop();
  });

  test('8. once a write failed, the methods of projects, worktrees and checkpoints answer with the StateFailure', async () => {
    const { engine, dir } = open();
    const project = engine.addProject({ root: repository(area) });
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(join(dir, 'state.db'));
    db.exec(`CREATE TRIGGER fail_all BEFORE UPDATE ON records BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    db.close();
    const { StateFailure } = await import('../src/engine.ts');
    const first = (() => {
      try {
        engine.updateProject(project.id, { title: 'x' });
      } catch (error) {
        return error;
      }
    })();
    expect(first).toBeInstanceOf(StateFailure);
    expect(() => engine.addProject({ root: area.folder() })).toThrow(StateFailure);
    await expect(engine.moveAgentWorkspace('a', { cwd: '.' }, { cwd: '.' })).rejects.toBeInstanceOf(StateFailure);
    await expect(engine.restoreCheckpoint({ turnId: 1, point: 'before', id: randomUUID(), expectedRestoreId: null })).rejects.toBeInstanceOf(StateFailure);
    await expect(engine.createWorktree({ id: randomUUID(), projectId: project.id })).rejects.toBeInstanceOf(StateFailure);
    await expect(engine.diffCheckpoint(1)).rejects.toBeInstanceOf(StateFailure);
    await engine.stop();
  });

  test('9. a move of an agent that reported work in the background is one write, which clears it', async () => {
    const { engine } = open();
    const root = repository(area);
    const other = area.folder('other');
    let gone!: () => void;
    engine.addAgent({
      name: 'a',
      cwd: root,
      adapter: {
        kind: 'fake',
        capabilities: { background: true },
        open: (input) => ({
          alive: true,
          exited: new Promise<void>((res) => (gone = res)),
          async runTurn() {
            input.onBackground?.([{ id: 'b1', kind: 'command' }]);
            return { text: 'ok', isError: false };
          },
          interrupt() {},
          close: () => gone(),
        }),
      },
    });
    await engine.ask(USER, 'a', 'one');
    expect(engine.agentRecord('a')!.status?.background).toHaveLength(1);
    const events: EngineEvent[] = [];
    engine.on((event) => events.push(event));
    await engine.moveAgentWorkspace('a', { cwd: root }, { cwd: other });
    await tick();
    const writes = events.filter((event) => event.type === 'agent');
    expect(writes).toHaveLength(1);
    expect(writes[0]!.record).toMatchObject({ cwd: other });
    expect((writes[0]!.record as { status?: { background?: unknown } }).status?.background).toBeUndefined();
    await engine.stop();
  });

  test('10. HEAD is not a name for a new branch: refused before anything is stored', async () => {
    const { engine } = open();
    const project = engine.addProject({ root: repository(area) });
    await expect(engine.createWorktree({ id: randomUUID(), projectId: project.id, branch: 'HEAD' })).rejects.toThrow(/not a valid name for a new branch/);
    expect(engine.snapshot().worktrees).toEqual([]);
    await engine.stop();
  });
});
