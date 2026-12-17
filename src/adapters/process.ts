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
  /**
   * Longest stdout line read, in bytes. A longer one is not kept: the child is
   * killed, `onLineTooLong` is told, and nothing more of its output is read.
   * Absent: no limit (the line is read whole, as `readline` does).
   */
  maxLineBytes?: number;
  onLineTooLong?: () => void;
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

  const onLine = (line: string) => {
    if (!line.trim()) return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return; // Not protocol output (a warning, a banner); ignore.
    }
    options.onJson(value);
  };
  const limit = options.maxLineBytes;
  if (limit === undefined) {
    createInterface({ input: child.stdout.setEncoding('utf8') }).on('line', onLine);
  } else {
    // Split by hand: `readline` holds a line whole before anyone can see how long it is.
    let parts: Buffer[] = [];
    let length = 0;
    let overflowed = false;
    const take = () => {
      const line = Buffer.concat(parts).toString('utf8');
      parts = [];
      length = 0;
      onLine(line.endsWith('\r') ? line.slice(0, -1) : line);
    };
    child.stdout.on('data', (chunk: Buffer) => {
      let start = 0;
      while (!overflowed && start < chunk.length) {
        const newline = chunk.indexOf(0x0a, start);
        const piece = chunk.subarray(start, newline === -1 ? chunk.length : newline);
        length += piece.length;
        if (length > limit) {
          overflowed = true;
          parts = [];
          kill();
          options.onLineTooLong?.();
          return;
        }
        parts.push(piece);
        if (newline === -1) return;
        take();
        start = newline + 1;
      }
    });
    child.stdout.on('end', () => {
      if (!overflowed && length > 0) take();
    });
  }

  const kill = () => {
    // Once it exited its pid may be another process's, and its tree is no longer reachable by it.
    if (child.pid === undefined || !running || child.exitCode !== null || child.signalCode !== null) return;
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

/** How long a probe's process may take to go once killed before the probe settles anyway. */
const PROBE_EXIT_CAP_MS = 5_000;

export interface ProbeOptions<T> {
  command: string;
  args: string[];
  cwd: string;
  shell?: boolean;
  /** Kills the CLI; the probe then rejects. */
  signal?: AbortSignal;
  timeoutMs: number;
  /** Names the CLI in the errors. */
  name: string;
  /** As in `openJsonl`: a longer line ends the probe with an error. */
  maxLineBytes?: number;
  /** Writes what the CLI must answer. */
  begin(child: JsonlProcess): void;
  /** Each line of the CLI: a value ends the probe with it, a throw ends it with that error. */
  onJson(value: unknown, child: JsonlProcess): T | undefined;
}

/**
 * Starts a CLI to ask it one thing, and ends it: the process is killed on every
 * path (answer, error, timeout, abort, exit) and the probe settles once it is
 * gone, or `PROBE_EXIT_CAP_MS` after the kill. Nothing of it is left pending.
 */
export function probeJsonl<T>(options: ProbeOptions<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let outcome: { value: T } | { error: Error } | undefined;
    let child: JsonlProcess | undefined;
    let timer: NodeJS.Timeout | undefined;
    const { signal } = options;
    const finish = (settled: { value: T } | { error: Error }) => {
      if (outcome) return;
      outcome = settled;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      const done = () => ('value' in settled ? resolve(settled.value) : reject(settled.error));
      if (!child) return done();
      child.kill();
      const cap = setTimeout(done, PROBE_EXIT_CAP_MS);
      void child.exited.then(() => {
        clearTimeout(cap);
        done();
      });
    };
    const fail = (text: string) => finish({ error: new Error(text) });
    const onAbort = () => fail(`${options.name} was stopped before it listed its models`);
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(
      () => fail(`${options.name} did not list its models within ${Math.round(options.timeoutMs / 1000)} s`),
      options.timeoutMs,
    );
    try {
      const started = openJsonl({
        command: options.command,
        args: options.args,
        cwd: options.cwd,
        shell: options.shell,
        maxLineBytes: options.maxLineBytes,
        onLineTooLong: () => fail(`${options.name} wrote a line longer than ${options.maxLineBytes} bytes`),
        onJson: (value) => {
          if (outcome) return;
          try {
            const result = options.onJson(value, started);
            if (result !== undefined) finish({ value: result });
          } catch (error) {
            finish({ error: error instanceof Error ? error : new Error(String(error)) });
          }
        },
      });
      child = started;
    } catch (error) {
      return finish({ error: error instanceof Error ? error : new Error(String(error)) });
    }
    child.closed.then(
      ({ code, stderr }) => fail(`${options.name} exited with code ${code} before it listed its models. ${stderr.trim()}`.trim()),
      (error: Error) => fail(`${options.name} could not run: ${error.message}`),
    );
    try {
      options.begin(child);
    } catch (error) {
      finish({ error: error instanceof Error ? error : new Error(String(error)) });
    }
  });
}
