import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AdapterEvent, AgentAdapter, AgentSession, SessionInput, TurnResult } from '../src/types.ts';

/**
 * Folders for a test file: all under one, named with a space and an accent, to
 * be removed at its end.
 */
export function scratchArea(label: string) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), `strelay ${label} é-`)));
  let made = 0;
  return {
    base,
    folder(name = 'p'): string {
      const path = join(base, `${name} ${++made}`);
      mkdirSync(path, { recursive: true });
      return realpathSync.native(path);
    },
  };
}

/** `git` in `cwd`, with an identity of its own and none of the engine's variables. */
export function git(cwd: string, ...args: string[]): string {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[name];
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** A repository with one commit (`a.txt`) in a new folder of `area`. */
export function repository(area: ReturnType<typeof scratchArea>, name = 'repo'): string {
  const root = area.folder(name);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(root, 'a.txt'), 'one\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'first');
  return root;
}

/**
 * Adapter whose sessions say the cwd and conversation they got: a turn whose
 * last line is "where" answers "<cwd>|<sessionId>"; one whose last line starts
 * with "write " runs `act(cwd, rest)` first (to change files as an agent would).
 * `hold()` keeps closed processes from being gone until `release()`.
 */
export function placed(kind = 'fake', act?: (cwd: string, what: string, emit: (event: AdapterEvent) => void) => Promise<void> | void) {
  const opens: SessionInput[] = [];
  const closes: number[] = [];
  let holding = false;
  const held: Array<() => void> = [];
  let count = 0;
  const adapter: AgentAdapter = {
    kind,
    capabilities: { fork: true, resume: true, interrupt: true, commands: true },
    open(input) {
      opens.push(input);
      const n = ++count;
      let gone!: () => void;
      const exited = new Promise<void>((res) => (gone = res));
      const sessionId = input.sessionId ?? `${input.forkFrom ? 'fork-' : ''}s${n}`;
      const run = async (prompt: string, onEvent: (event: AdapterEvent) => void): Promise<TurnResult> => {
        onEvent({ type: 'session', sessionId });
        const last = prompt.split('\n').at(-1)!;
        if (act && /^(write|run) /.test(last)) await act(input.cwd, last, onEvent);
        return { sessionId, text: last === 'where' ? `${input.cwd}|${sessionId}` : last, isError: false };
      };
      const session: AgentSession & { alive: boolean } = {
        alive: true,
        exited,
        runTurn: run,
        runCommand: (text, onEvent) => (text.startsWith('/act ') ? run(text.slice(5), onEvent) : undefined),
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

export const tick = (ms = 5) => new Promise((res) => setTimeout(res, ms));
