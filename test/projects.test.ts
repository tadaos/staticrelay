import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { Engine } from '../src/engine.ts';
import { USER, type AgentAdapter, type AgentSession, type EngineEvent, type SessionInput, type TurnResult } from '../src/types.ts';

/** Every folder a test makes goes under one, removed at the end; names with a space and an accent. */
const base = mkdtempSync(join(tmpdir(), 'strelay projetos é-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));
let made = 0;
const folder = (name = 'p') => {
  const path = join(base, `${name} ${++made}`);
  mkdirSync(path, { recursive: true });
  return realpathSync.native(path);
};

/**
 * Adapter whose sessions say the cwd and conversation they got: each turn
 * answers "<cwd>|<sessionId>". `exits` controls when a closed process is gone:
 * by default at once; `hold()` keeps the next ones until `release()`.
 */
function placed(kind = 'fake') {
  const opens: SessionInput[] = [];
  const closes: number[] = [];
  let holding = false;
  const held: Array<() => void> = [];
  let count = 0;
  const adapter: AgentAdapter = {
    kind,
    capabilities: { fork: true, resume: true },
    open(input) {
      opens.push(input);
      const n = ++count;
      let gone!: () => void;
      const exited = new Promise<void>((res) => (gone = res));
      const sessionId = input.sessionId ?? `${input.forkFrom ? 'fork-' : ''}s${n}`;
      const session: AgentSession & { alive: boolean } = {
        alive: true,
        exited,
        async runTurn(prompt, onEvent) {
          onEvent({ type: 'session', sessionId });
          const last = prompt.split('\n').at(-1)!;
          return { sessionId, text: last === 'where' ? `${input.cwd}|${sessionId}` : last, isError: false } satisfies TurnResult;
        },
        interrupt() {},
        close() {
          closes.push(n);
          session.alive = false;
          if (holding) held.push(gone);
          else gone();
        },
      };
      return session;
    },
  };
  return {
    adapter,
    opens,
    closes,
    hold: () => (holding = true),
    release: () => {
      holding = false;
      for (const go of held.splice(0)) go();
    },
  };
}

const tick = (ms = 5) => new Promise((res) => setTimeout(res, ms));

describe('projects', () => {
  test('several projects, a folder without Git among them; the title is the folder name unless given', async () => {
    const engine = new Engine();
    const events: EngineEvent[] = [];
    engine.on((event) => events.push(event));
    const one = engine.addProject({ root: folder('um') });
    const two = engine.addProject({ root: folder('dois'), title: '  Segundo\nprojeto ', setup: { command: 'node', args: ['setup.mjs'] } });
    expect(one.title).toMatch(/^um \d+$/);
    expect(two.title).toBe('Segundo projeto');
    expect(two.setup).toEqual({ command: 'node', args: ['setup.mjs'] });
    expect(engine.snapshot().projects).toEqual([one, two]);
    await tick();
    expect(events.filter((event) => event.type === 'project').map((event) => event.record)).toEqual([one, two]);
    await engine.stop();
  });

  test('a root must be an existing folder, and one root is one project, by any alias', async () => {
    const engine = new Engine();
    const root = folder();
    expect(() => engine.addProject({ root: join(root, 'missing') })).toThrow(/does not exist/);
    const project = engine.addProject({ root });
    expect(() => engine.addProject({ root: join(root, '.', '') })).toThrow(/already the root of project/);
    // A junction (Windows) or a link to the same folder is the same root.
    const alias = join(base, `alias ${++made}`);
    symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => engine.addProject({ root: alias })).toThrow(/already the root of project/);
    if (process.platform === 'win32') expect(() => engine.addProject({ root: root.toUpperCase() })).toThrow(/already the root/);
    expect(project.root).toBe(realpathSync.native(root));
    // Taken out, the root can be registered again, as another project.
    engine.removeProject(project.id);
    const again = engine.addProject({ root: alias });
    expect(again.id).not.toBe(project.id);
    expect(again.root).toBe(project.root);
    await engine.stop();
  });

  test('update changes the title and the setup, never the root; remove keeps the record', async () => {
    const engine = new Engine();
    const project = engine.addProject({ root: folder(), setup: { command: 'node' } });
    expect(engine.updateProject(project.id, { title: 'Novo' }).title).toBe('Novo');
    expect(engine.updateProject(project.id, { setup: null }).setup).toBeUndefined();
    expect(() => engine.updateProject(project.id, { root: base } as never)).toThrow(/root of a project never changes/);
    expect(() => engine.updateProject(project.id, { setup: { command: '' } })).toThrow(/setup.command/);
    expect(() => engine.updateProject(project.id, { setup: { command: 'node', args: [1] } as never })).toThrow(/setup.args/);
    expect(() => engine.updateProject(project.id, { title: '   ' })).toThrow(/blank/);
    const removed = engine.removeProject(project.id);
    expect(removed).toEqual({ id: project.id, title: 'Novo', root: project.root, removed: true });
    expect(engine.snapshot().projects).toEqual([removed]);
    expect(() => engine.updateProject(project.id, { title: 'x' })).toThrow(/was removed/);
    expect(() => engine.removeProject(project.id)).toThrow(/was removed/);
    expect(() => engine.removeProject('nope')).toThrow(/unknown project/);
    await engine.stop();
  });

  test('a project an agent works in, a removed agent too, is not removed', async () => {
    const engine = new Engine();
    const project = engine.addProject({ root: folder() });
    const { adapter } = placed();
    engine.addAgent({ name: 'a', adapter, workspace: { projectId: project.id } });
    expect(() => engine.removeProject(project.id)).toThrow(/agents work in project .*\(a\)/);
    engine.removeAgent('a');
    expect(() => engine.removeProject(project.id)).toThrow(/\(a\)/);
    // The removed agent lets go of it without coming back.
    await engine.moveAgentWorkspace('a', { projectId: project.id }, { cwd: base });
    expect(engine.agentRecord('a')).toMatchObject({ removed: true, cwd: realpathSync.native(base) });
    expect(engine.agentRecord('a')!.workspace).toBeUndefined();
    expect(engine.removeProject(project.id).removed).toBe(true);
    await engine.stop();
  });
});

describe('the folder of an agent', () => {
  test('an agent of a folder of its own works as before', async () => {
    const engine = new Engine();
    const { adapter, opens } = placed();
    const cwd = folder();
    engine.addAgent({ name: 'a', adapter, cwd });
    expect(await engine.ask(USER, 'a', 'where')).toBe(`${cwd}|s1`);
    expect(engine.agentRecord('a')).toMatchObject({ cwd });
    expect(engine.agentRecord('a')!.workspace).toBeUndefined();
    expect(opens[0]!.cwd).toBe(cwd);
    expect(engine.snapshot().conversations[0]!.cwd).toBeUndefined();
    await engine.stop();
  });

  test('an agent at the root of a project works in it, and its conversation says so', async () => {
    const engine = new Engine();
    const root = folder();
    const project = engine.addProject({ root });
    const { adapter, opens } = placed();
    engine.addAgent({ name: 'a', adapter, workspace: { projectId: project.id } });
    expect(engine.agentRecord('a')).toMatchObject({ cwd: root, workspace: { projectId: project.id } });
    expect(await engine.ask(USER, 'a', 'where')).toBe(`${root}|s1`);
    expect(opens[0]!.cwd).toBe(root);
    expect(engine.snapshot().conversations[0]).toMatchObject({ sessionId: 's1', cwd: root });
    await engine.stop();
  });

  test('a cwd and a workspace do not go together; a cwd other than the bound folder is refused', async () => {
    const engine = new Engine();
    const root = folder();
    const project = engine.addProject({ root });
    const { adapter } = placed();
    expect(() => engine.addAgent({ name: 'a', adapter, cwd: root, workspace: { projectId: project.id } })).toThrow(/not both/);
    expect(() => engine.addAgent({ name: 'a', adapter, workspace: { projectId: 'nope' } })).toThrow(/unknown project/);
    expect(() => engine.addAgent({ name: 'a', adapter, workspace: { projectId: project.id, worktreeId: 'w' } })).toThrow(
      /agent.moveWorkspace/,
    );
    engine.addAgent({ name: 'a', adapter, workspace: { projectId: project.id } });
    await engine.ask(USER, 'a', 'one');
    engine.removeAgent('a');
    // Added again: its place stays, given the same folder or none.
    expect(() => engine.addAgent({ name: 'a', adapter, cwd: folder() })).toThrow(/move it with agent.moveWorkspace/);
    engine.addAgent({ name: 'a', adapter, cwd: root });
    expect(engine.agentRecord('a')).toMatchObject({ workspace: { projectId: project.id }, sessionId: 's1' });
    engine.removeAgent('a');
    engine.addAgent({ name: 'a', adapter });
    expect(engine.agentRecord('a')).toMatchObject({ workspace: { projectId: project.id }, cwd: root, sessionId: 's1' });
    // Restored: the same place.
    engine.removeAgent('a');
    engine.restoreAgent('a', adapter);
    expect(engine.agentRecord('a')).toMatchObject({ workspace: { projectId: project.id }, cwd: root });
    await engine.stop();
  });

  test('a root that went away refuses the turn, saying so; back, the agent works again', async () => {
    const engine = new Engine();
    const root = folder();
    const project = engine.addProject({ root });
    const { adapter, opens } = placed();
    engine.addAgent({ name: 'a', adapter, workspace: { projectId: project.id } });
    const aside = `${root} fora`;
    renameSync(root, aside);
    await expect(engine.ask(USER, 'a', 'where')).rejects.toThrow(/is missing/);
    expect(opens).toHaveLength(0);
    // Nothing moves to it either.
    await expect(engine.moveAgentWorkspace('a', { projectId: project.id }, { projectId: project.id })).rejects.toThrow(/is missing/);
    renameSync(aside, root);
    expect(await engine.ask(USER, 'a', 'where')).toBe(`${root}|s1`);
    await engine.stop();
  });

  test('a fork of an agent at a root works there too; a helper of it as well', async () => {
    const engine = new Engine();
    const root = folder();
    const project = engine.addProject({ root });
    const { adapter, opens } = placed();
    engine.addAgent({ name: 'a', adapter, workspace: { projectId: project.id } });
    await engine.ask(USER, 'a', 'one');
    engine.forkAgent('a', { name: 'b' });
    expect(engine.agentRecord('b')).toMatchObject({ workspace: { projectId: project.id }, cwd: root, forkFrom: { agent: 'a', sessionId: 's1' } });
    expect(await engine.ask(USER, 'b', 'where')).toBe(`${root}|fork-s2`);
    expect(opens[1]).toMatchObject({ cwd: root, forkFrom: 's1' });
    // A native copy goes on in the folder the conversation ran in: not elsewhere.
    expect(() => engine.forkAgent('a', { name: 'c', cwd: folder() })).toThrow(/goes on only there/);
    await engine.stop();
  });
});

describe('moving an agent', () => {
  test('to another folder: its process goes first, and its next turn starts a new conversation there', async () => {
    const engine = new Engine();
    const root = folder();
    const other = folder();
    const project = engine.addProject({ root });
    const { adapter, opens, closes } = placed();
    engine.addAgent({ name: 'a', adapter, cwd: root });
    expect(await engine.ask(USER, 'a', 'where')).toBe(`${root}|s1`);
    const moved = await engine.moveAgentWorkspace('a', { cwd: root }, { cwd: other });
    expect(closes).toEqual([1]);
    expect(moved).toMatchObject({ cwd: other });
    expect(moved.sessionId).toBeUndefined();
    // The conversation it left keeps the folder it ran in.
    expect(engine.snapshot().conversations).toEqual([expect.objectContaining({ sessionId: 's1', cwd: root })]);
    expect(await engine.ask(USER, 'a', 'where')).toBe(`${other}|s2`);
    expect(opens[1]!.sessionId).toBeUndefined();
    // It goes on with that one only there.
    expect(() => engine.switchSession('a', 's1')).toThrow(/ran in .*goes on only there/);
    await engine.moveAgentWorkspace('a', { cwd: other }, { projectId: project.id });
    engine.switchSession('a', 's1');
    expect(await engine.ask(USER, 'a', 'where')).toBe(`${root}|s1`);
    expect(opens.at(-1)!.sessionId).toBe('s1');
    await engine.stop();
  });

  test('to a place of the same folder: the process and the conversation stay', async () => {
    const engine = new Engine();
    const root = folder();
    const project = engine.addProject({ root });
    const { adapter, opens, closes } = placed();
    engine.addAgent({ name: 'a', adapter, cwd: root });
    await engine.ask(USER, 'a', 'one');
    const moved = await engine.moveAgentWorkspace('a', { cwd: root }, { projectId: project.id });
    expect(moved).toMatchObject({ sessionId: 's1', workspace: { projectId: project.id }, cwd: root });
    expect(closes).toEqual([]);
    expect(engine.snapshot().conversations[0]).toMatchObject({ sessionId: 's1', cwd: root });
    await engine.ask(USER, 'a', 'two');
    expect(opens).toHaveLength(1);
    // And back, the same: nothing closes.
    const back = await engine.moveAgentWorkspace('a', { projectId: project.id }, { cwd: root });
    expect(back.workspace).toBeUndefined();
    expect(back.sessionId).toBe('s1');
    expect(closes).toEqual([]);
    await engine.stop();
  });

  test('refused when the agent is not where expected, busy, or has messages waiting', async () => {
    const engine = new Engine();
    const root = folder();
    const project = engine.addProject({ root });
    let release!: () => void;
    const adapter: AgentAdapter = {
      kind: 'fake',
      open: () => ({
        alive: true,
        runTurn: () => new Promise<TurnResult>((res) => (release = () => res({ text: 'ok', isError: false }))),
        interrupt() {},
        close() {},
      }),
    };
    engine.addAgent({ name: 'a', adapter, cwd: root });
    await expect(engine.moveAgentWorkspace('a', { projectId: project.id }, { cwd: base })).rejects.toThrow(/not where expected/);
    await expect(engine.moveAgentWorkspace('a', { cwd: base }, { cwd: root })).rejects.toThrow(/not where expected/);
    await expect(engine.moveAgentWorkspace('nope', { cwd: root }, { cwd: base })).rejects.toThrow(/unknown agent/);
    await expect(engine.moveAgentWorkspace('a', { cwd: root }, { cwd: join(base, 'none') })).rejects.toThrow(/does not exist/);
    await expect(engine.moveAgentWorkspace('a', { cwd: root }, { projectId: project.id, extra: 1 } as never)).rejects.toThrow(/unknown field/);
    const first = engine.ask(USER, 'a', 'one');
    const second = engine.ask(USER, 'a', 'two');
    await tick();
    await expect(engine.moveAgentWorkspace('a', { cwd: root }, { cwd: base })).rejects.toThrow(/middle of a turn/);
    release();
    await first;
    await tick();
    release();
    await second;
    engine.hasAgent('a');
    await engine.stop();
  });

  test('a queue with a message waiting is refused', async () => {
    const engine = new Engine();
    const root = folder();
    let stop: ((result: TurnResult) => void) | undefined;
    const adapter: AgentAdapter = {
      kind: 'fake',
      open: () => ({
        alive: true,
        runTurn: () => new Promise<TurnResult>((res) => (stop = res)),
        interrupt: () => stop?.({ text: 'interrupted', isError: true, interrupted: true }),
        close() {},
      }),
    };
    engine.addAgent({ name: 'a', adapter, cwd: root });
    engine.addAgent({ name: 'b', adapter, cwd: root });
    const asked = engine.ask(USER, 'a', 'one').catch(() => {});
    await tick();
    engine.interrupt('a', { hold: true });
    await asked;
    // A message of another agent does not let a held agent go on: it waits.
    engine.send('b', 'a', 'later');
    expect(engine.agentRecord('a')!.held).toBe(true);
    await expect(engine.moveAgentWorkspace('a', { cwd: root }, { cwd: base })).rejects.toThrow(/messages waiting/);
    await engine.stop();
  });

  test('waits for the old process; meanwhile the agent takes no message, and a second move is refused', async () => {
    const engine = new Engine({ interruptGraceMs: 50, exitCapMs: 50 });
    const root = folder();
    const other = folder();
    const fake = placed();
    engine.addAgent({ name: 'a', adapter: fake.adapter, cwd: root });
    await engine.ask(USER, 'a', 'one');
    fake.hold();
    let done = false;
    const moving = engine.moveAgentWorkspace('a', { cwd: root }, { cwd: other }).then((record) => {
      done = true;
      return record;
    });
    await tick(20);
    expect(done).toBe(false);
    expect(engine.agentRecord('a')!.cwd).toBe(root);
    expect(() => engine.submit('a', 'now', 'send')).toThrow(/moving to another folder/);
    expect(() => engine.resetSession('a')).toThrow(/moving/);
    expect(() => engine.switchSession('a', 's1')).toThrow(/moving/);
    expect(() => engine.updateAgent('a', { role: 'x' })).toThrow(/moving/);
    await expect(engine.moveAgentWorkspace('a', { cwd: root }, { cwd: other })).rejects.toThrow(/already moving/);
    fake.release();
    expect((await moving).cwd).toBe(other);
    expect(await engine.ask(USER, 'a', 'where')).toBe(`${other}|s2`);
    await engine.stop();
  });

  test('an old process that does not end, even killed: the agent stays where it was', async () => {
    const engine = new Engine({ interruptGraceMs: 10, exitCapMs: 30 });
    const root = folder();
    const fake = placed();
    engine.addAgent({ name: 'a', adapter: fake.adapter, cwd: root });
    await engine.ask(USER, 'a', 'one');
    fake.hold();
    await expect(engine.moveAgentWorkspace('a', { cwd: root }, { cwd: base })).rejects.toThrow(/did not end/);
    expect(engine.agentRecord('a')).toMatchObject({ cwd: root, sessionId: 's1' });
    fake.release();
    await engine.stop();
  });

  test('removed while it moves: nothing moves', async () => {
    const engine = new Engine({ interruptGraceMs: 50, exitCapMs: 50 });
    const root = folder();
    const fake = placed();
    engine.addAgent({ name: 'a', adapter: fake.adapter, cwd: root });
    await engine.ask(USER, 'a', 'one');
    fake.hold();
    const moving = engine.moveAgentWorkspace('a', { cwd: root }, { cwd: base });
    await tick();
    engine.removeAgent('a');
    fake.release();
    await expect(moving).rejects.toThrow(/removed meanwhile/);
    expect(engine.agentRecord('a')!.cwd).toBe(root);
    await engine.stop();
  });

  test('a conversation of unknown folder goes on with an agent of its own folder, not with one of a registered place', async () => {
    const engine = new Engine();
    const root = folder();
    const project = engine.addProject({ root });
    const { adapter } = placed();
    // Of an earlier run: a conversation, with no folder said.
    engine.addAgent({ name: 'a', adapter, cwd: root, sessionId: 'old' });
    engine.resetSession('a');
    engine.switchSession('a', 'old');
    engine.resetSession('a');
    await engine.moveAgentWorkspace('a', { cwd: root }, { projectId: project.id });
    expect(() => engine.switchSession('a', 'old')).toThrow(/is not known/);
    await engine.stop();
  });
});

describe('the state', () => {
  test('a reopen keeps the projects, the places and the folders of the conversations', async () => {
    const dir = folder('state');
    const dbPath = join(dir, 'state.db');
    const root = folder();
    const first = new Engine({ dbPath, workDir: dir });
    const project = first.addProject({ root });
    const { adapter } = placed();
    first.addAgent({ name: 'a', adapter, workspace: { projectId: project.id } });
    await first.ask(USER, 'a', 'one');
    await first.stop();
    const second = new Engine({ dbPath, workDir: dir });
    expect(second.snapshot().projects).toEqual([project]);
    expect(second.agentRecord('a')).toMatchObject({ workspace: { projectId: project.id }, cwd: root, sessionId: 's1' });
    second.addAgent({ name: 'a', adapter: placed().adapter });
    expect(second.agentRecord('a')).toMatchObject({ workspace: { projectId: project.id }, sessionId: 's1' });
    expect(second.snapshot().conversations[0]).toMatchObject({ cwd: root });
    await second.stop();
  });

  test('a file of an earlier version opens with no projects, and its agents keep their folders', async () => {
    const dir = folder('old');
    const dbPath = join(dir, 'state.db');
    const { Store } = await import('../src/store.ts');
    const store = new Store(dbPath);
    store.put([{ type: 'agent', record: { name: 'a', adapter: 'fake', cwd: dir, sessionId: 'x', busy: false } }]);
    store.close();
    const engine = new Engine({ dbPath, workDir: dir });
    expect(engine.snapshot().projects).toEqual([]);
    engine.addAgent({ name: 'a', adapter: placed().adapter, cwd: dir });
    expect(engine.agentRecord('a')).toMatchObject({ cwd: dir, sessionId: 'x' });
    expect(engine.agentRecord('a')!.workspace).toBeUndefined();
    await engine.stop();
  });
});
