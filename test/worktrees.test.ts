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
    expect(events.filter((event) => event.type === 'worktree').map((event) => (event.record as WorktreeRecord).status)).toEqual(['creating', 'ready']);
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
    await expect(engine.createWorktree({ id: randomUUID(), projectId: project.id, branch: 'a..b' })).rejects.toThrow(/not a valid branch name/);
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
    const id = randomUUID();
    const making = second.createWorktree({ id, projectId: project.id, runSetup: true });
    // Once the checkout is there, the setup is what runs.
    for (let i = 0; i < 500 && !existsSync(join(dir, '.relay', 'wt')); i++) await tick(20);
    for (let i = 0; i < 500 && !second.snapshot().worktrees!.some((w) => w.id === id && existsSync(join(w.path, 'a.txt'))); i++) await tick(20);
    await tick(200);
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
