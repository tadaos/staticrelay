/** How `strelay run` reads the person's answers on the terminal, a hidden one included. */
import { StringDecoder } from 'node:string_decoder';

/** What the reader needs of its input: process.stdin, or a stand-in for tests. */
export interface TerminalInput {
  isTTY?: boolean;
  setRawMode?(raw: boolean): unknown;
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  on(event: 'end' | 'close', listener: () => void): unknown;
  removeListener(event: string, listener: (...args: never[]) => void): unknown;
  resume(): unknown;
  pause(): unknown;
}

export interface TerminalReader {
  /** The next line typed, or undefined once the input ended. */
  nextLine(): Promise<string | undefined>;
  /**
   * A line typed without being shown. On a terminal the echo is off (raw mode)
   * for that line only, and each key counts as it comes: Enter ends it,
   * backspace takes a character back, Ctrl+D or the end of the input give
   * undefined, and Ctrl+C gives undefined and then calls `onInterrupt`, with the
   * terminal back in its normal mode. Not a terminal: the next line, as it came.
   */
  hiddenLine(): Promise<string | undefined>;
  /** Ends a hidden read under way, as if refused: the terminal goes back to its normal mode. False if none was. */
  cancelHidden(): boolean;
  close(): void;
}

/**
 * Reads lines from `input`, without readline: a hidden line must not reach
 * anything that keeps lines, and in raw mode Ctrl+C is a character, not a signal.
 */
export function terminalReader(
  input: TerminalInput,
  onInterrupt: () => void = () => {},
  /** The terminal could not be put back to its normal mode: told here, never thrown into the input's stream. */
  onFailure: (error: unknown) => void = () => {},
): TerminalReader {
  const lines: string[] = [];
  let partial = '';
  let ended = false;
  /** The previous character ended a line with "\r": a "\n" right after it is the same end. */
  let afterReturn = false;
  let waiter: ((line: string | undefined) => void) | undefined;
  /** The waiter of a hidden read from a pipe (a plain next line), so that it can be cancelled. */
  let hiddenWaiter: ((line: string | undefined) => void) | undefined;
  let hidden: { typed: string; done: (line: string | undefined, interrupted?: boolean) => void } | undefined;

  const deliver = (line: string) => {
    if (waiter) {
      const told = waiter;
      waiter = undefined;
      told(line);
    } else lines.push(line);
  };

  // A character of several bytes may come split between two chunks.
  let decoder = new StringDecoder('utf8');
  const onData = (chunk: Buffer | string) => {
    for (const char of typeof chunk === 'string' ? chunk : decoder.write(chunk)) {
      const skip = afterReturn && char === '\n';
      afterReturn = false;
      if (skip) continue;
      if (hidden) {
        if (char === '\r' || char === '\n') {
          afterReturn = char === '\r';
          hidden.done(hidden.typed);
        } else if (char === '\u0003') hidden.done(undefined, true);
        else if (char === '\u0004') hidden.done(undefined);
        else if (char === '\u007f' || char === '\b') hidden.typed = Array.from(hidden.typed).slice(0, -1).join('');
        else hidden.typed += char;
        continue;
      }
      if (char === '\r' || char === '\n') {
        afterReturn = char === '\r';
        deliver(partial);
        partial = '';
      } else partial += char;
    }
  };
  const onEnd = () => {
    if (ended) return;
    ended = true;
    if (partial) {
      deliver(partial);
      partial = '';
    }
    hidden?.done(undefined);
    waiter?.(undefined);
    waiter = undefined;
  };
  input.on('data', onData);
  input.on('end', onEnd);
  input.on('close', onEnd);
  input.resume();

  const nextLine = (): Promise<string | undefined> => {
    if (lines.length > 0) return Promise.resolve(lines.shift());
    if (ended) return Promise.resolve(undefined);
    return new Promise((resolve) => (waiter = resolve));
  };

  return {
    nextLine,
    hiddenLine: () => {
      const tty = input.isTTY === true && typeof input.setRawMode === 'function';
      // Typed ahead, it was shown already; and from a pipe nothing is shown at all.
      if (lines.length > 0 || ended) return nextLine();
      if (!tty) {
        return new Promise((resolve) => {
          hiddenWaiter = (line) => {
            hiddenWaiter = undefined;
            resolve(line);
          };
          waiter = hiddenWaiter;
        });
      }
      return new Promise((resolve) => {
        // What was typed of the line so far is part of it.
        const typed = partial;
        partial = '';
        input.setRawMode!(true);
        hidden = {
          typed,
          done: (line, interrupted) => {
            hidden = undefined;
            // Settled whatever putting the terminal back does; a failure goes to `onFailure`, not up the stream.
            let failed: { error: unknown } | undefined;
            try {
              input.setRawMode!(false);
            } catch (error) {
              failed = { error };
            }
            resolve(line);
            if (failed) onFailure(failed.error);
            else if (interrupted) onInterrupt();
          },
        };
      });
    },
    cancelHidden: () => {
      if (hiddenWaiter && waiter === hiddenWaiter) {
        waiter = undefined;
        hiddenWaiter(undefined);
        return true;
      }
      if (!hidden) return false;
      // Nothing of what was being typed (a character half come included) carries over to the next line.
      partial = '';
      decoder = new StringDecoder('utf8');
      hidden.done(undefined);
      return true;
    },
    close: () => {
      input.removeListener('data', onData);
      input.removeListener('end', onEnd);
      input.removeListener('close', onEnd);
      input.pause();
      onEnd();
    },
  };
}
