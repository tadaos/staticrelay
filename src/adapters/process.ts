import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export interface JsonlOptions {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Kills the child when aborted; `closed` then rejects with the abort reason. */
  signal?: AbortSignal;
  /** Called for every stdout line that parses as JSON. */
  onJson: (value: unknown) => void;
  /**
   * Run through the shell. Needed on Windows for CLIs installed as npm shims
   * (.cmd). Only use with fixed arguments: nothing is escaped.
   */
  shell?: boolean;
}

export interface JsonlProcess {
  /**
   * Writes one JSON document as a line on the child's stdin. False when stdin is
   * already closed, so the line surely went nowhere; true does not say the child read it.
   * `failed` is called if the pipe breaks before the line is out (the child closed it).
   */
  write(value: unknown, failed?: () => void): boolean;
  /** Closes the child's stdin. */
  end(text?: string): void;
  /** Kills the child and everything it started. */
  kill(): void;
  readonly pid: number | undefined;
  /**
   * False once the child exited (or could not start), even while its output is
   * still open: a descendant may hold it, and `closed` then comes later.
   */
  readonly running: boolean;
  /** Resolves once the child is gone (exited, or could not start); never rejects. */
  readonly exited: Promise<void>;
  /** Settles when the child exits and its output is closed; rejects if it could not start or was aborted. */
  readonly closed: Promise<{ code: number | null; stderr: string }>;
}

/** Starts a CLI that speaks one JSON document per line. Shared by all CLI adapters. */
export function openJsonl(options: JsonlOptions): JsonlProcess {
  // With a shell Node wants one command line, not a command plus arguments.
  const [command, args] = options.shell
    ? [[options.command, ...options.args].join(' '), []]
    : [options.command, options.args];
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell: options.shell ?? false,
    // Own console / process group: a Ctrl+C aimed at the host should not reach
    // the agent, which the host interrupts through the protocol instead. Not
    // through the Windows shell: `codex app-server` started that way never answers.
    detached: !(options.shell && process.platform === 'win32'),
  });

  let running = true;
  let exit!: () => void;
  const exited = new Promise<void>((resolve) => (exit = resolve));
  child.on('exit', () => {
    running = false;
    exit();
  });
  child.on('error', () => {
    running = false;
    exit();
  });

  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-8000);
  });

  const lines = createInterface({ input: child.stdout.setEncoding('utf8') });
  lines.on('line', (line) => {
    if (!line.trim()) return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return; // Not protocol output (a warning, a banner); ignore.
    }
    options.onJson(value);
  });

  const kill = () => {
    if (child.pid === undefined || child.exitCode !== null) return;
    if (process.platform === 'win32') {
      // child.kill() would leave the CLI's own children (shells, MCP servers) behind.
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    } else {
      try {
        process.kill(-child.pid, 'SIGTERM'); // The whole group.
      } catch {
        child.kill('SIGTERM');
      }
    }
  };
  const signal = options.signal;
  if (signal?.aborted) kill();
  signal?.addEventListener('abort', kill, { once: true });

  const closed = new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
    child.on('error', (error) => {
      signal?.removeEventListener('abort', kill);
      reject(error);
    });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', kill);
      if (signal?.aborted) {
        const reason: unknown = signal.reason;
        reject(reason instanceof Error ? reason : new Error('aborted'));
      } else {
        resolve({ code, stderr });
      }
    });
  });

  child.stdin.on('error', () => {}); // The child may exit before reading it all.

  return {
    write: (value, failed) => {
      if (!child.stdin.writable) return false;
      child.stdin.write(`${JSON.stringify(value)}\n`, (error) => {
        if (error) failed?.();
      });
      return true;
    },
    end: (text) => void child.stdin.end(text),
    kill,
    pid: child.pid,
    get running() {
      return running;
    },
    exited,
    closed,
  };
}

/** One-shot form: write `stdin`, close it, and wait for the child to exit. */
export function runJsonl(
  options: JsonlOptions & { stdin: string },
): Promise<{ code: number | null; stderr: string }> {
  const child = openJsonl(options);
  child.end(options.stdin);
  return child.closed;
}
