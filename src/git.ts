import { spawn, spawnSync } from 'node:child_process';

/**
 * Variables that would make Git pick another repository, checkout or index than
 * the one a call names: never inherited. A capture sets its own index on top.
 */
const REPOSITORY_VARIABLES = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
];

/** The environment of a process the host runs: the engine's, without the variables above. */
export function hostEnvironment(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(env)) {
    if (REPOSITORY_VARIABLES.includes(name.toUpperCase())) delete env[name];
  }
  return { ...env, ...extra };
}

/** What Git gets besides: no prompt of any kind, messages in English. */
const GIT_ENV = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LC_ALL: 'C', LANG: 'C' };

/** Settings for every Git call, never written to any configuration. */
const gitConfig = (): string[] => (process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : []);

export interface RunOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** The process (its whole tree) is killed past this. */
  timeoutMs: number;
  /** Bytes of stdout kept; past them the process is killed and `truncated` set. */
  maxOutput: number;
  /** Written to stdin, which is then closed. */
  input?: string | Buffer;
  /**
   * False: the process gets no stdout or stderr at all (both discarded at the
   * spawn), so no amount of output stops it and no descendant can hold a pipe
   * of ours open after it ends (a setup script). Default true.
   */
  collect?: boolean;
}

export interface RunResult {
  /**
   * Exit code; null when killed (a stop, the time limit, more output than
   * `maxOutput`) or it could not start: a run that did not end by itself never
   * counts as one that succeeded.
   */
  code: number | null;
  stdout: Buffer;
  /** The end of stderr, cut short. */
  stderr: string;
  /** Stdout passed `maxOutput`: the process was killed there. */
  truncated: boolean;
  timedOut: boolean;
  /** Killed by `kill()` (a stop). */
  killed: boolean;
  /** Why it could not start (`ENOENT`, say). */
  startError?: string;
}

/** A process of the host under way: tracked until it is gone, killed with its tree. */
export interface HostProcess {
  readonly result: Promise<RunResult>;
  /** Resolves once the process is gone (or never started); never rejects. */
  readonly exited: Promise<void>;
  kill(): void;
}

/** How long the output of a process that ended may still take to arrive, past its exit. */
const PIPE_GRACE_MS = 2_000;

/** Kills `pid` and everything it started. */
function killTree(pid: number): void {
  if (process.platform === 'win32') {
    // A plain kill would leave the children behind (a hook of Git, what a setup script started).
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }).on('error', () => {});
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Gone already.
      }
    }
  }
}

/**
 * Runs a program with explicit arguments, never through a shell: with a time
 * limit, a limit of output, nothing to answer on stdin, and its own process
 * group (a Ctrl+C aimed at the host does not reach it).
 */
export function runHost(command: string, args: string[], options: RunOptions): HostProcess {
  let finish!: (result: RunResult) => void;
  const result = new Promise<RunResult>((resolve) => (finish = resolve));
  let gone!: () => void;
  const exited = new Promise<void>((resolve) => (gone = resolve));
  const chunks: Buffer[] = [];
  let size = 0;
  let stderr = '';
  let truncated = false;
  let timedOut = false;
  let killed = false;
  let running = true;
  const quiet = options.collect === false;
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? hostEnvironment(),
      stdio: [options.input !== undefined ? 'pipe' : 'ignore', quiet ? 'ignore' : 'pipe', quiet ? 'ignore' : 'pipe'],
      windowsHide: true,
      shell: false,
      detached: true,
    });
  } catch (error) {
    gone();
    finish({ code: null, stdout: Buffer.alloc(0), stderr: '', truncated, timedOut, killed, startError: (error as NodeJS.ErrnoException).code ?? String(error) });
    return { result, exited, kill() {} };
  }
  const stop = () => {
    if (!running || child.pid === undefined) return;
    killTree(child.pid);
  };
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, options.timeoutMs);
  child.stdout?.on('data', (chunk: Buffer) => {
    if (truncated) return;
    if (size + chunk.length > options.maxOutput) {
      chunks.push(chunk.subarray(0, options.maxOutput - size));
      size = options.maxOutput;
      truncated = true;
      stop();
      return;
    }
    chunks.push(chunk);
    size += chunk.length;
  });
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-4000);
  });
  if (child.stdin) {
    child.stdin.on('error', () => {});
    child.stdin.end(options.input ?? '');
  }
  let startError: string | undefined;
  let settled = false;
  let drain: NodeJS.Timeout | undefined;
  const settle = (code: number | null) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    clearTimeout(drain);
    const cut = truncated || timedOut || killed || startError !== undefined;
    finish({ code: cut ? null : code, stdout: Buffer.concat(chunks), stderr, truncated, timedOut, killed, ...(startError ? { startError } : {}) });
  };
  child.on('error', (error: NodeJS.ErrnoException) => {
    startError = error.code ?? error.message;
    running = false;
    gone();
    settle(null);
  });
  child.on('exit', (code) => {
    running = false;
    gone();
    // The result follows the process, not its pipes: a descendant that kept them open must not hold the caller.
    // What is still in the pipes gets a short while to arrive.
    drain = setTimeout(() => {
      child.stdout?.destroy();
      child.stderr?.destroy();
      settle(code);
    }, PIPE_GRACE_MS);
  });
  child.on('close', (code) => settle(code));
  return {
    result,
    exited,
    kill() {
      killed = true;
      stop();
    },
  };
}

/** Why a host process failed, in a short line: never its whole output. */
export function failureOf(what: string, result: RunResult, timeoutMs: number): string {
  if (result.startError) return `${what} could not start (${result.startError})`;
  if (result.killed) return `${what} was stopped (the engine stopped)`;
  if (result.timedOut) return `${what} did not end within ${timeoutMs < 10_000 ? `${timeoutMs} ms` : `${Math.round(timeoutMs / 1000)} s`}`;
  if (result.truncated) return `${what} wrote more output than expected`;
  const line = result.stderr
    .split(/\r?\n/)
    .map((text) => text.trim())
    .filter((text) => text && !/^hint:/i.test(text))
    .slice(0, 2)
    .join(' ');
  const said = line.length > 300 ? `${line.slice(0, 299)}…` : line;
  return `${what} exited with code ${result.code}${said ? `: ${said}` : ''}`;
}

export interface GitOptions {
  /** Index the call works on (a capture's own); the checkout's when absent. */
  indexFile?: string;
  /** More variables (an identity of the engine for a commit). */
  env?: Record<string, string>;
  timeoutMs?: number;
  maxOutput?: number;
  input?: string | Buffer;
}

/** How long a Git call may take, and how much it may write, unless a call says. */
export const GIT_TIMEOUT_MS = 120_000;
export const GIT_MAX_OUTPUT = 16 * 1024 * 1024;

/** `git <args>` in `cwd`, as `runHost` runs it, with the settings above. */
export function runGit(cwd: string, args: string[], options: GitOptions = {}): HostProcess {
  return runHost('git', [...gitConfig(), ...args], {
    cwd,
    env: hostEnvironment({ ...GIT_ENV, ...(options.indexFile ? { GIT_INDEX_FILE: options.indexFile } : {}), ...options.env }),
    timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS,
    maxOutput: options.maxOutput ?? GIT_MAX_OUTPUT,
    input: options.input,
  });
}

/**
 * `git <args>` in `cwd`, waited for here, for the recovery of the state as an
 * engine opens (before it runs anything else). Undefined when Git could not run.
 */
export function gitSync(cwd: string, args: string[], timeoutMs = 30_000): { code: number | null; stdout: string } | undefined {
  try {
    const result = spawnSync('git', [...gitConfig(), ...args], {
      cwd,
      env: hostEnvironment(GIT_ENV),
      timeout: timeoutMs,
      windowsHide: true,
      encoding: 'utf8',
      maxBuffer: GIT_MAX_OUTPUT,
    });
    if (result.error) return undefined;
    return { code: result.status, stdout: result.stdout };
  } catch {
    return undefined;
  }
}

/** The paths Git lists in `--porcelain -z` output of `worktree list`, as written. */
export function listedWorktrees(output: string): string[] {
  return output
    .split('\0')
    .filter((field) => field.startsWith('worktree '))
    .map((field) => field.slice('worktree '.length));
}
